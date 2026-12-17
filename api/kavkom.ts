// ── Webhook Kavkom → CRM U'mob ────────────────────────────────────────────────
// Fonction serverless Vercel : Kavkom pousse ici ses événements d'appel.
// Portage COMPLET de l'ancien api/ringover.ts (mêmes fonctionnalités) adapté
// aux payloads Kavkom — doc « Documentation API » + « Utiliser les Webhooks
// Kavkom » du centre d'aide (vérifiées 08/12/2026) :
//
// GET  /api/kavkom        → diagnostic : variables présentes + derniers appels
//   déjà consignés dans le CRM (avec lien de replay). ?cdr_uuid=...&replay=1
//   relance l'analyse IA sur la transcription stockée dans le CRM.
// POST /api/kavkom        → deux formats poussés par Kavkom sur le MÊME endpoint :
//   1. CDR JSON (fin d'appel) : xml_cdr_uuid, direction, status, duration/billsec,
//      caller_id_number / outside_number, destination_number / caller_destination,
//      start_stamp, recording_url → activité « appel » dans la timeline
//      (matching par numéro ; sinon fiche Suspect créée automatiquement) ;
//   2. TRANSCRIPTION : POST DISTINCT, Content-Type application/x-www-form-urlencoded,
//      corps cdr_uuid=<xml_cdr_uuid>&transcription_data=<JSON URL-encodé, tableau
//      d'objets {transcript}> → rattache la transcription à l'activité (fusion par
//      cdr_uuid) puis analyse IA Mistral : résumé, sentiment, sujets, score,
//      extraction, scorecard 7 critères du Plan de vente U'mob, tâche auto.
//   Les événements « live » (callId + state, SANS xml_cdr_uuid) sont du bruit : ignorés.
//
// Variables d'environnement Vercel : SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
//   MISTRAL_API_KEY, KAVKOM_WEBHOOK_SECRET (recommandé : secret exigé sur chaque
//   POST — header x-webhook-secret à déclarer dans la config du webhook Kavkom,
//   ou ?secret=XXX dans l'URL endpoint), KAVKOM_NOS_NUMEROS (optionnel : repli
//   pour le sens de l'appel si le champ direction manquait), KAVKOM_NOS_NOMS
//   (membres de l'équipe U'mob : jamais créés comme contacts clients).

// ── Accès shardé à l'état du CRM (table crm_etat) ────────────────────────────
// La ligne `main` contient tout l'état SAUF le tableau `entreprises`, qui est
// réparti dans des lignes `ent-0000`, `ent-0001`, ... d'environ 1 Mo de JSON
// chacune. Raison : un PATCH de la ligne complète (~10 Mo de jsonb) dépasse
// le statement_timeout de Postgres (erreur 57014) ; des écritures de ~1 Mo
// passent en quelques centaines de ms.

// ⚠️ DOIT RESTER IDENTIQUE à TAILLE_SHARD de src/lib/supabase.ts (même découpe).
const SHARD_TAILLE = 400_000; // 08/12 : 1 Mo dépassait le statement_timeout en écriture

export function decouperShards(etat: any): { base: any; shards: { id: string; data: any }[] } {
  const ents: any[] = Array.isArray(etat?.entreprises) ? etat.entreprises : [];
  const base = { ...etat, entreprises: [] as any[] };
  const shards: { id: string; data: any }[] = [];
  let cur: any[] = [], t = 0, n = 0;
  for (const e of ents) {
    const s = JSON.stringify(e).length;
    if (cur.length && t + s > SHARD_TAILLE) {
      shards.push({ id: "ent-" + String(n).padStart(4, "0"), data: { entreprises: cur } });
      n++; cur = []; t = 0;
    }
    cur.push(e); t += s;
  }
  if (cur.length) shards.push({ id: "ent-" + String(n).padStart(4, "0"), data: { entreprises: cur } });
  return { base, shards };
}

function baseRest(sup: string): string {
  return sup.replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
}

/** Lit main + tous les shards et renvoie l'état fusionné (dédupliqué par id).
 * ⚠️ 08/12 : un SELECT unique (main + tous les shards) explosait le
 * statement_timeout Supabase (erreur 57014) dès que l'état a grossi
 * (~14 700 entreprises). On lit main d'abord, puis les shards PAR PETITS LOTS
 * (5 par requête) : chaque instruction reste petite, donc sous le timeout. */
export async function lireEtat(sup: string, cle: string): Promise<{ etat: any; maj: string | null; nbShards: number }> {
  const base = baseRest(sup);
  const h = { apikey: cle, Authorization: `Bearer ${cle}`, "Content-Type": "application/json" };
  const rm = await fetch(base + "/rest/v1/crm_etat?id=eq.main&select=id,data,maj", { headers: h });
  if (!rm.ok) throw new Error("lecture crm_etat " + rm.status + " " + (await rm.text()).slice(0, 200));
  const mainRows: any[] = await rm.json();
  const main = mainRows.find((x) => x.id === "main") || mainRows[0];
  if (!main || !main.data) throw new Error("ligne main introuvable");
  const etat: any = main.data;
  const vus = new Set<string>();
  const ents: any[] = [];
  const ajouter = (liste: any[]) => {
    for (const e of liste || []) if (e && e.id && !vus.has(e.id)) { vus.add(e.id); ents.push(e); }
  };
  ajouter(Array.isArray(etat.entreprises) ? etat.entreprises : []);
  const rl = await fetch(base + "/rest/v1/crm_etat?select=id&id=like.ent-%25&order=id", { headers: h });
  if (!rl.ok) throw new Error("liste shards " + rl.status + " " + (await rl.text()).slice(0, 200));
  const ids: string[] = (await rl.json()).map((x: any) => String(x.id)).sort();
  // lots en PARALLÈLE (8 par 8) : la lecture séquentielle prenait des minutes
  // quand Supabase était chargé → timeouts des fonctions Vercel en cascade.
  const lots: string[][] = [];
  for (let i = 0; i < ids.length; i += 8) lots.push(ids.slice(i, i + 8));
  const reponses = await Promise.all(lots.map(async (lot) => {
    const rb = await fetch(base + "/rest/v1/crm_etat?select=id,data&id=in.(\"" + lot.join("\",\"") + "\")", { headers: h });
    if (!rb.ok) throw new Error("lecture shards lot " + lot[0] + " " + rb.status + " " + (await rb.text()).slice(0, 200));
    return (await rb.json()) as any[];
  }));
  for (const rows of reponses) {
    rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    for (const s of rows) ajouter((s.data || {}).entreprises);
  }
  etat.entreprises = ents;
  return { etat, maj: main.maj || null, nbShards: ids.length };
}

/** Écrit l'état en shards : PATCH de main (petit) + upsert de chaque shard + ménage. */
export async function ecrireEtat(sup: string, cle: string, etat: any): Promise<{ nbShards: number; staleSupprimes: number }> {
  const base = baseRest(sup);
  const h = { apikey: cle, Authorization: `Bearer ${cle}`, "Content-Type": "application/json" };
  const { base: baseData, shards } = decouperShards(etat);
  const maj = new Date().toISOString();
  const r = await fetch(base + "/rest/v1/crm_etat?id=eq.main", {
    method: "PATCH", headers: { ...h, Prefer: "return=minimal" },
    body: JSON.stringify({ data: baseData, maj }),
  });
  if (!r.ok) throw new Error("ecriture main " + r.status + " " + (await r.text()).slice(0, 200));
  // shards en PARALLÈLE (5 par 5) : l'écriture séquentielle de ~40 shards
  // faisait dépasser la durée max de la fonction Vercel → résumé perdu juste
  // avant l'enregistrement.
  const lotsS: typeof shards[] = [];
  for (let i = 0; i < shards.length; i += 5) lotsS.push(shards.slice(i, i + 5));
  for (const lot of lotsS) {
    const echecs: string[] = [];
    await Promise.all(lot.map(async (s) => {
      const rr = await fetch(base + "/rest/v1/crm_etat", {
        method: "POST", headers: { ...h, Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ id: s.id, data: s.data, maj }),
      });
      if (!rr.ok) echecs.push(s.id + " HTTP " + rr.status + " " + (await rr.text()).slice(0, 100));
    }));
    if (echecs.length) throw new Error("ecriture shards " + echecs.join(" | ").slice(0, 200));
  }
  const rl = await fetch(base + "/rest/v1/crm_etat?select=id&id=like.ent-%25", { headers: h });
  const exist: any[] = rl.ok ? await rl.json() : [];
  const gards = new Set(shards.map((s) => s.id));
  const stale = exist.map((x) => x.id).filter((id) => !gards.has(id));
  if (stale.length) {
    const rd = await fetch(base + '/rest/v1/crm_etat?id=in.("' + stale.join('","') + '")', { method: "DELETE", headers: h });
    if (!rd.ok) throw new Error("cleanup shards " + rd.status);
  }
  return { nbShards: shards.length, staleSupprimes: stale.length };
}


const EVENEMENTS_BRUIT = ["ringing", "answered", "answer", "contact", "in_progress", "created", "updated", "update"];

const OPTIONS_MODE_LIVRAISON = ["Scooter électrique", "Scooter thermique", "Vélo électrique", "Cargo bike", "Voiture", "À pied", "Uber Eats / Deliveroo", "Mixte"];
const OPTIONS_FRANCHISEUR = ["Indépendant", "Domino's Pizza", "Burger King", "McDonald's", "KFC", "Subway", "Pizza Hut", "O'Tacos", "La Boîte à Pizza"];
const OPTIONS_ACTIVITE = ["Restauration rapide", "Restauration traditionnelle", "Livraison de repas", "Boulangerie / Pâtisserie", "Commerce floral", "Alimentation bio", "Commerce de détail", "Services", "Autre"];

const PROMPT_SYSTEME =
  "Tu analyses la transcription d'un appel téléphonique reçu par la société U'mob (location de scooters électriques à des professionnels, surtout restauration/livraison). Réponds UNIQUEMENT par un objet JSON, sans markdown, qui COMMENCE DIRECTEMENT par la clé \"resume\" — JAMAIS d'enveloppe externe (interdit : {\"PERSPECTIVE\":{…}}, {\"reponse\":{…}}) — avec exactement ces clés : " +
  "PERSPECTIVE : tu fais partie de l'équipe commerciale d'U'mob — TU ES U'MOB. Rédige le résumé du point de vue du commercial U'mob : l'interlocuteur externe est « le client » ou « le prospect » ; parle de « notre offre », « nos scooters », « notre pack Confort Plus » — JAMAIS de la société U'mob à la 3e personne (« la société U'mob propose… » interdit). Écris U'mob EXACTEMENT ainsi, avec l'apostrophe — jamais « UMob », « Umob », « U mob » ni « U-Mob ». " +
  "resume (résumé factuel en 2-3 phrases en français), sentiment ('positif', 'neutre' ou 'négatif'), sujets (sujets, objections et signaux d'achat séparés par des virgules), score (entier de 1 à 5, qualité commerciale de l'appel), action (prochaine action recommandée en une phrase), delaiJours (entier 1 à 14 : nombre de jours avant l'action recommandée ; si l'interlocuteur ou le salarié dit un délai précis dans l'appel ('je rappelle demain', 'la semaine prochaine'), calcule-le en jours ; sinon réponds 2), " +
  "extraction (objet avec : nomEntreprise, ville, secteur, franchiseur, activite, modeLivraison, prenom, nom, role, email, besoin — chaque valeur est une chaîne). " +
  "scorecard (objet avec 7 critères du Plan de vente U'mob version téléphone, chacun { note: entier 0, 1 ou 2 (0 = absent, 1 = partiel, 2 = maîtrisé), j: une phrase factuelle justifiant la note) : accueil (accueil & cadre de l'appel), decouverte (découverte flotte & coûts : nombre de scooters, usage, coût essence mensuel, pannes), decisionnaire (décisionnaire & timing identifiés), comparatif (comparatif systématique : thermique, concurrent ou ancienne génération U'mob), prix (règle d'or : le prix n'est JAMAIS donné avant les 4 validations offre/maintenance/produit/48 mois — note 2 si la règle est respectée, 0 si le prix est annoncé trop tôt), objections (objections traitées sans confrontation, « c'est trop cher » → demander pourquoi), prochaineEtape (prochaine étape datée — l'objectif de l'appel sédentaire : qualifier + booker le RDV terrain)). Critère non observable dans cet appel → note 0 et j = 'non observé'. " +
  "Pour extraction : " +
  "franchiseur : uniquement si l'interlocuteur le dit explicitement, choisi parmi [" + OPTIONS_FRANCHISEUR.join(", ") + "] ; réponds 'Indépendant' seulement s'il le dit explicitement. " +
  "activite : choisi parmi [" + OPTIONS_ACTIVITE.join(", ") + "]. " +
  "modeLivraison : mode de livraison utilisé, choisi parmi [" + OPTIONS_MODE_LIVRAISON.join(", ") + "] ; si une plateforme de livraison est mentionnée (Uber Eats, Deliveroo, Just Eat, Stuart…), réponds 'Uber Eats / Deliveroo' ; plusieurs modes cités -> 'Mixte'. " +
  "nomEntreprise : nom de l'entreprise s'il le dit ; ville : ville mentionnée ; secteur : secteur d'activité mentionné ; prenom/nom/role : UNIQUEMENT si c'est l'INTERLOCUTEUR EXTERNE (le client ou prospect appelé) qui se présente ; JAMAIS le salarié U'mob qui répond (il dit souvent son propre prénom en décrochant) ; email : adresse dictée ; besoin : besoin exprimé en une phrase courte (nombre de scooters, zone, budget, délai…). " +
  "ATTENTION AU SENS DE L'APPEL : la transcription peut être un appel SORTANT, voire un MESSAGE LAISSÉ SUR UN RÉPONDEUR par un commercial U'mob (il se présente, ex. « Corentin Surand de la société U'mob », et laisse un numéro de rappel). Si c'est le cas, renvoie AUSSI la clé voicemail: true, et : resume reprend UNIQUEMENT ce qui est dit dans le message (motif annoncé MOT POUR MOT, numéro à rappeler) — JAMAIS de motif inventé (« demande de devis », « demande d'information » interdits si non prononcés dans le message) ; extraction (nomEntreprise, ville, secteur, franchiseur, activite, modeLivraison, prenom, nom, role, email) reste TOTALEMENT VIDE ; scorecard: null, score: null, sujets: '', sentiment: 'neutre' (aucune conversation n'a eu lieu : rien n'est observable, donc PAS de scorecard) ; action = UNIQUEMENT la relance que le commercial U'mob a lui-même annoncée dans le message, mots pour mots (« je te rappelle demain matin » → « Rappeler demain matin comme annoncé dans le message » ; « rappelle-moi au 06… » → « Rappeler le prospect s'il n'a pas rappelé », avec le délai annoncé s'il y en a un). Si le message n'annonce RIEN de précis : action = « Rappeler le prospect » et delaiJours = 1. JAMAIS de SMS ni de 48h si ce n'est pas dit mot pour mot dans le message. L'action est TOUJOURS tournée vers le PROSPECT, JAMAIS « relancer Corentin Surand » ni un membre de l'équipe U'mob. " +
  "nomEntreprise : ne mets JAMAIS « U'mob », « Umob », « Youmab », « UMAB », « Youmob » ni aucune variante : c'est NOTRE propre société, jamais le client. " +
  "MODÈLES DE SCOOTERS U'MOB : la gamme s'écrit EXACTEMENT « Infinity Pro », « Compact Pro », « Daily Pro » (version livraison : « S4-S5 Delivery »). Dans resume, sujets et extraction, utilise TOUJOURS ces orthographes exactes — jamais « Infiniti Pro », « Infinity », « Compact pro », « DailyPro » ni d'autres variantes écorchées ; si la transcription déforme un nom de modèle, écris-le correctement. " +
  "CONTEXTE D'ATTRIBUTION (règle absolue) : une information mentionnée dans un AUTRE contexte que le prospect actuel ne doit JAMAIS lui être attribuée : autre entreprise (ancienne société, projet parallèle), passé (« à l'époque »), hypothèse ou exemple. Exemple typique : « j'avais une pizzeria à l'époque, j'avais 4-5 scooters » décrit une ANCIENNE société : le prospect ne livre PAS aujourd'hui avec ces scooters ; n'en déduis NI modeLivraison, NI qu'il « compare notre offre » ou « livre déjà » avec du thermique. Quand le prospect évoque une ancienne société, dis-le explicitement dans resume (« son ancienne pizzeria… »), et ne déduis rien de la flotte d'une autre société. De même, une comparaison de prix annoncée (« je vais comparer ») ne signifie PAS qu'il a des rendez-vous avec des concurrents : ne l'affirme que s'il le dit. " +
  "RÈGLES ABSOLUES : n'invente RIEN, ne devine RIEN ; chaque champ de extraction reste une chaîne vide si l'information n'est pas explicitement dite dans la transcription.";

const attendre = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Extraction du texte de transcription depuis la réponse RÉELLE de
// GET /v2/transcriptions/{call_id} : [{ transcription_data: { speeches: [{ text }], text } }]
// (priorité au format confirmé en prod ; repli sur le scan générique)
const extraireTexte = (j: any): string => {
  const tab = Array.isArray(j) ? j : [j];
  for (const el of tab) {
    const td = el?.transcription_data ?? el?.data?.transcription_data;
    if (td && Array.isArray(td.speeches) && td.speeches.length) {
      const phrases = td.speeches.map((s: any) => (typeof s?.text === "string" ? s.text.trim() : "")).filter(Boolean);
      if (phrases.length) return phrases.join("\n");
    }
    if (typeof td?.text === "string" && td.text.trim().length > 20) return td.text.trim();
    if (typeof el?.summary?.text === "string" && el.summary.text.trim().length > 20) return el.summary.text.trim();
  }
  const parcourir = (x: any, profondeur: number): string => {
    if (x == null || profondeur > 4) return "";
    if (typeof x === "string") return x.trim();
    if (Array.isArray(x)) {
      const morceaux = x.map((e: any) => parcourir(e, profondeur + 1)).filter(Boolean);
      return morceaux.length ? morceaux.join("\n") : "";
    }
    if (typeof x === "object") {
      for (const k of ["transcription", "transcript", "text", "content", "summary", "sentence", "message"]) {
        if (typeof x[k] === "string" && x[k].trim()) return x[k].trim();
      }
      if (x.data) { const r = parcourir(x.data, profondeur + 1); if (r) return r; }
      if (Array.isArray(x.list)) { const r = parcourir(x.list, profondeur + 1); if (r) return r; }
      // objet résultat direct : concaténer les valeurs texte
      const vals = Object.values(x).map((v: any) => parcourir(v, profondeur + 1)).filter(Boolean);
      return vals.length ? vals.join("\n") : "";
    }
    return "";
  };
  return parcourir(j, 0);
};


export default async function handler(req: any, res: any) {
  const env = process.env;
  const SUP: string = env.SUPABASE_URL || "";
  const KEY: string = env.SUPABASE_SERVICE_ROLE_KEY || "";
  const MIST: string = env.MISTRAL_API_KEY || "";
  const SECRET_WHH: string = env.KAVKOM_WEBHOOK_SECRET || "";
  const NOS_NUMEROS: string[] = (env.KAVKOM_NOS_NUMEROS || "").split(",").map((s: string) => s.replace(/\D/g, "")).filter(Boolean);
  const epureNom = (s: any) => String(s || "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ");
  const NOS_NOMS: string[] = (env.KAVKOM_NOS_NOMS || "Corentin Surand").split(",").map(epureNom).filter(Boolean);
  // 15/12 : mapping extension Kavkom → e-mail CRM (ex. "901=corentin.surand@umob.fr,902=nicolas.surand@umob.fr")
  // sert à attribuer l'appel (activité) à la bonne personne (auteur), donc au bon agenda/calendrier Outlook.
  const EXT_AUTEUR = new Map<string, string>((env.KAVKOM_EXTENSIONS || "").split(",").map((s: string) => s.split("=")).filter((p: string[]) => p.length === 2 && p[0].trim()).map((p: string[]) => [p[0].trim(), p[1].trim().toLowerCase()]));
  // Un membre de l'équipe U'mob (qui se présente au téléphone) ne doit JAMAIS devenir un contact client
  const estEquipe = (p: any, n: any): boolean => {
    const c = epureNom(String(p || "") + " " + String(n || "")).trim();
    if (!c || c.length < 4) return false;
    return NOS_NOMS.some((x) => c === x || (x.length >= 5 && (c.includes(x) || x.includes(c))));
  };

  if (req.method === "GET") {
    // ── MODE ICS (?ics=1&cle=…&mail=…) : agenda du CRM en calendrier ICS
    // (abonnement Outlook « à partir du web », sens unique CRM → Outlook,
    // lecture seule). Filtre par auteur si &mail= est fourni (calendrier par
    // commercial) ; sans &mail= : toutes les tâches de l'équipe.
    // cle = n'importe lequel des secrets déjà configurés (ICS_SECRET,
    // INBOUND_EMAIL_SECRET ou KAVKOM_WEBHOOK_SECRET) — pas de nouvelle variable.
    try {
      const urlI = new URL(req.url || "/", "http://localhost");
      // 16/12 : export CSV des contacts du CRM, importable dans Kavkom (CRM Kavkom → Importer).
      // GET /api/kavkom?contacts=csv&cle=<ICS_SECRET|INBOUND_EMAIL_SECRET|KAVKOM_WEBHOOK_SECRET>
      if (urlI.searchParams.get("contacts") === "csv") {
        const secC = String(urlI.searchParams.get("cle") || "");
        const autoriseC = [env.ICS_SECRET, env.INBOUND_EMAIL_SECRET, env.KAVKOM_WEBHOOK_SECRET].some((v) => v && v === secC);
        if (!autoriseC) { res.status(403).json({ ok: false, erreur: "cle invalide" }); return; }
        if (!SUP || !KEY) { res.status(500).json({ ok: false, erreur: "variables Supabase absentes" }); return; }
        const stC = await lireEtat(SUP, KEY);
        const entsC: any[] = stC.etat?.entreprises || [];
        const nomEnt = new Map<string, string>(); for (const e of entsC) nomEnt.set(e.id, e.nomCommercial || e.nom || "");
        const csvTxt = (v: any) => { const s = String(v ?? ""); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
        const lignes = ["prenom,nom,email,telephone,role,entreprise"];
        for (const c of (stC.etat?.contacts || [])) {
          const ents = (c.entrepriseIds || []).map((id: string) => nomEnt.get(id) || "").filter(Boolean).join("; ");
          lignes.push([c.prenom, c.nom, c.email, c.tel, c.role, ents].map(csvTxt).join(","));
        }
        const body = "\ufeff" + lignes.join("\r\n");
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", 'attachment; filename="contacts-crm-umob.csv"');
        res.status(200).send(body);
        return;
      }
      if (urlI.searchParams.get("ics")) {
        const secI = String(urlI.searchParams.get("cle") || "");
        const autorise = [env.ICS_SECRET, env.INBOUND_EMAIL_SECRET, env.KAVKOM_WEBHOOK_SECRET].some((v) => v && v === secI);
        if (!autorise) { res.status(403).json({ ok: false, erreur: "cle invalide" }); return; }
        if (!SUP || !KEY) { res.status(500).json({ ok: false, erreur: "variables Supabase absentes" }); return; }
        const mailF = String(urlI.searchParams.get("mail") || "").trim().toLowerCase();
        const strict = urlI.searchParams.get("strict") === "1";
        const closI = urlI.searchParams.get("clos") === "1"; // 14/12 : tâches clôturées = STATUS:CANCELLED (barrées) au lieu de disparaître
        const { etat: etI } = await lireEtat(SUP, KEY);
        // Date d'échéance : "jj/mm/aaaa" ou ISO — jamais d'invention, on saute.
        const parseEch = (s: any): Date | null => {
          const v = String(s || "").trim();
          const m = (a: RegExp, y: number, mo: number, d: number) => { const x = a.exec(v); return x ? new Date(Number(x[y]), Number(x[mo]) - 1, Number(x[d])) : null; };
          return m(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, 3, 2, 1) || m(/^(\d{4})-(\d{2})-(\d{2})/, 1, 2, 3);
        };
        const escI = (s: any) => String(s == null ? "" : s).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\,").replace(/\r?\n/g, "\\n");
        const pliI = (l: string) => { // repli des lignes > 72 caractères (spec ICS)
          if (l.length <= 72) return [l];
          const morceaux: string[] = []; let cur = l.slice(0, 72);
          for (let p = 72; p < l.length; p += 71) morceaux.push(" " + l.slice(p, p + 71));
          return [cur, ...morceaux];
        };
        const stampI = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
        const dateI = (d: Date) => String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
        const auteurOk = (a: any) => !mailF || String(a || "").trim().toLowerCase() === mailF || (!a && !strict);
        const limite = Date.now() - 30 * 86400000; // les plus de 30 jours de retard partent
        const lignesI: string[] = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Umob CRM//Agenda//FR", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
          "X-WR-CALNAME:" + escI("Agenda CRM U'mob" + (mailF ? " — " + mailF : " (équipe)")),
          // Indique à Outlook la fréquence de rafraîchissement souhaitée (1 h).
          "X-PUBLISHED-TTL:PT1H",
          // VTIMEZONE obligatoire pour qu'Outlook honore le TZID=Europe/Paris
          // (sans lui, Outlook rejette l'heure et affiche « journée entière »).
          "BEGIN:VTIMEZONE", "TZID:Europe/Paris",
          "BEGIN:STANDARD", "DTSTART:19701025T030000", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100",
          "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "TZNAME:CET", "END:STANDARD",
          "BEGIN:DAYLIGHT", "DTSTART:19700329T020000", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200",
          "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "TZNAME:CEST", "END:DAYLIGHT",
          "END:VTIMEZONE"];
        let nbI = 0;
        for (const e of etI.entreprises || []) {
          for (const ac of (e as any).activites || []) {
            if (!ac || !ac.echeance || (ac.fait && !closI)) continue;
            if (ac.type !== "tache" && ac.type !== "reunion") continue;
            if (!auteurOk(ac.auteur)) continue;
            const d = parseEch(ac.echeance); if (!d || d.getTime() < limite) continue;
            const hm = /^([0-2]?\d):([0-5]\d)(:[0-5]\d)?$/.exec(String(ac.heureEche || "").trim());
            const titreI = ((ac.type === "reunion" ? "📅 " : "🔔 ") + String(ac.texte || "").split("\n")[0]).slice(0, 140) + " — " + ((e as any).nomCommercial || (e as any).nom || "");
            lignesI.push(...pliI("BEGIN:VEVENT"), ...pliI("UID:crm-" + (e as any).id + "-" + String(ac.echeance).replace(/\W/g, "") + "-" + String(ac.texte || "").length),
              ...pliI("DTSTAMP:" + stampI()),
              ...(hm ? pliI("DTSTART;TZID=Europe/Paris:" + dateI(d) + "T" + hm[1].padStart(2, "0") + hm[2] + "00") : pliI("DTSTART;VALUE=DATE:" + dateI(d))),
              ...pliI("SUMMARY:" + escI(titreI)),
              ...pliI("DESCRIPTION:" + escI("Tâche CRM U'mob — fiche : " + ((e as any).nomCommercial || (e as any).nom || "") + "\n" + (ac.texte || ""))),
              // 14/12 — TÂCHE HORODATÉE (heureEche) : événement bloquant +
              // RAPPEL à l'heure prévue (VALARM au début de l'événement).
              // Sans heure prévue : journée entière, aucun rappel inventé.
              ...(ac.fait ? pliI("STATUS:CANCELLED") : []),
              ...(hm
                ? [...pliI("TRANSP:OPAQUE"),
                   ...pliI("BEGIN:VALARM"), "ACTION:DISPLAY",
                   ...pliI("DESCRIPTION:" + escI("Rappel : " + titreI)),
                   "TRIGGER:PT0M", "END:VALARM",
                   "END:VEVENT"]
                : [ "TRANSP:TRANSPARENT", "END:VEVENT" ]);
            nbI++;
          }
        }
        for (const dl of etI.deals || []) {
          if (!dl || !dl.echeance || (dl.fait && !closI) || !dl.action) continue;
          if (!auteurOk(dl.auteur)) continue;
          const d = parseEch(dl.echeance); if (!d || d.getTime() < limite) continue;
          lignesI.push(...pliI("BEGIN:VEVENT"), ...pliI("UID:crm-deal-" + dl.id + "-" + String(dl.echeance).replace(/\W/g, "")),
            ...pliI("DTSTAMP:" + stampI()), ...pliI("DTSTART;VALUE=DATE:" + dateI(d)),
            ...pliI("SUMMARY:" + escI(("🎯 " + dl.action + " — " + dl.nom).slice(0, 140))),
            ...pliI("DESCRIPTION:" + escI("Action du deal « " + dl.nom + " » — étape : " + dl.etape + (dl.notes ? "\n" + dl.notes : ""))),
            ...(dl.fait ? pliI("STATUS:CANCELLED") : []),
            "TRANSP:TRANSPARENT", "END:VEVENT");
          nbI++;
        }
        lignesI.push("END:VCALENDAR");
        res.setHeader("Content-Type", "text/calendar; charset=utf-8");
        res.setHeader("Cache-Control", "public, max-age=300");
        res.setHeader("Content-Disposition", "inline; filename=\"agenda-crm-umob.ics\"");
        res.status(200).send(lignesI.join("\r\n"));
        return;
      }
    } catch (errI: any) {
      res.status(500).json({ ok: false, erreur: "ics: " + String((errI && errI.message) || errI) });
      return;
    }
    // ── MODE LÉGER (?journal=1) : lit UNIQUEMENT la ligne kavkom-journal, sans
    // scanner tout l'état (~15 Mo de shards). Indispensable quand la base est
    // lente/saturée et que le diag complet time out. ──
    try {
      const urlJ = new URL(req.url || "/", "http://localhost");
      if (urlJ.searchParams.get("journal")) {
        const j: any = { ok: true, service: "kavkom-journal" };
        const baseJ = SUP.replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
        const hJ = { apikey: KEY, Authorization: "Bearer " + KEY };
        const rj = await fetch(baseJ + "/rest/v1/crm_etat?select=data&id=eq.kavkom-journal", { headers: hJ });
        const rowsj: any[] = rj.ok ? await rj.json() : [];
        const entrees = (rowsj[0] && rowsj[0].data && Array.isArray(rowsj[0].data.entrees)) ? rowsj[0].data.entrees : [];
        j.journal = entrees.slice(-30).reverse();
        return res.status(200).json(j);
      }
    } catch (e: any) { return res.status(200).json({ ok: false, erreur: String(e).slice(0, 200) }); }
    // ── DIAGNOSTIC : variables + appels déjà consignés dans le CRM (replay) ──
    const diag: any = { ok: true, service: "kavkom-webhook-diag", taches: undefined as any;, variables: {
      SUPABASE_URL: !!SUP, SUPABASE_SERVICE_ROLE_KEY: !!KEY, MISTRAL_API_KEY: !!MIST,
      KAVKOM_WEBHOOK_SECRET: !!SECRET_WHH, KAVKOM_NOS_NUMEROS: !!env.KAVKOM_NOS_NUMEROS, KAVKOM_NOS_NOMS: !!env.KAVKOM_NOS_NOMS,
    }, etapes: [] };
    if (SUP && KEY) {
      try {
        const { etat: etatC } = await lireEtat(SUP, KEY);
        const appelsCRM: any[] = [];
        for (const e of etatC.entreprises || []) {
          for (const a of e.activites || []) {
            if (a.appelId) appelsCRM.push({ entreprise: e.nomCommercial || e.nom, entrepriseId: e.id, appelId: a.appelId, numero: a.numeroAppel || null, sens: a.directionAppel || null, duree: a.dureeAppel || null, transcription: String(a.transcription || "").length, resumeIA: !!a.resumeIA, pourReplay: "/api/kavkom?cdr_uuid=" + a.appelId + "&replay=1" });
          }
        }
        diag.appelsCRM = appelsCRM.slice(-15).reverse();
        // ── Recherche d'entreprise côté serveur (?cherche=…&secret=…) : scan
        // nom + nom commercial + tel des ~14 700 fiches pour vérifier ce qui est
        // RÉELLEMENT en base (utile quand une fiche créée disparaît du CRM). ──
        const qch = String(req.query.cherche || "").trim().toLowerCase();
        if (qch) {
          const qd = qch.replace(/\D/g, "");
          const trouve: any[] = [];
          for (const e of etatC.entreprises || []) {
            const champs = [e.nom, e.nomCommercial, e.ville].map((x: any) => String(x || "").toLowerCase());
            const tel = String(e.tel || "").replace(/\D/g, "");
            if (champs.some((c: string) => c.includes(qch)) || (qd.length >= 3 && tel.includes(qd))) {
              trouve.push({ id: e.id, nom: e.nom, nomCommercial: e.nomCommercial || null, ville: e.ville || null, tel: e.tel || null, statut: e.statut || null, nbActivites: (e.activites || []).length, maj: e.maj || null, champsIA: (e as any).champsIA || null,
                // codes UTF-16 du nom : détecte les caractères INVISIBLES (espace
                // insécable U+00A0, zéro largeur U+200B…) qui cassent la recherche.
                nomCodes: Array.from(String(e.nom || "")).map((cx: string) => cx.codePointAt(0)) });
            }
          }
          diag.recherche = { q: qch, nb: trouve.length, fiches: trouve.slice(0, 20) };
        }
        if (!diag.appelsCRM.length) diag.noteCRM = "aucun appel consigné dans le CRM — passe un appel test puis reviens ici";
        // journal des POST reçus (ligne kavkom-journal de crm_etat)
        try {
          const base = SUP.replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
          const h = { apikey: KEY, Authorization: "Bearer " + KEY };
          const rj = await fetch(base + "/rest/v1/crm_etat?select=data&id=eq.kavkom-journal", { headers: h });
          const rowsj: any[] = rj.ok ? await rj.json() : [];
          const entrees = (rowsj[0] && rowsj[0].data && Array.isArray(rowsj[0].data.entrees)) ? rowsj[0].data.entrees : [];
          diag.journal = entrees.slice(-12).reverse();
          if (!diag.journal.length) diag.noteJournal = "aucun POST reçu depuis l'installation du webhook — si tu as passé un appel, Kavkom ne l'a pas encore poussé (config non sauvegardée ou case CDR décochée)";
        } catch (e: any) { diag.noteJournal = "journal illisible: " + String(e).slice(0, 100); }
      } catch (e: any) { diag.noteCRM = "lecture CRM impossible: " + String(e).slice(0, 120); }
    } else { diag.erreur = "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY manquantes"; }
    // ── REPLAY : ?cdr_uuid=...&replay=1 → relance le pipeline IA sur cet appel ──
    const urlReq2 = new URL(req.url || "/", "http://localhost");
  const urlReq = new URL(req.url || "/", "http://localhost");
    const pid = (urlReq.searchParams.get("cdr_uuid") || "").trim();
    if (pid && urlReq.searchParams.get("replay")) {
      try {
        const host = (req.headers && (req.headers.host || req.headers["x-forwarded-host"])) || "umob-crm.vercel.app";
        const rep = await fetch("https://" + host + "/api/kavkom", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-webhook-secret": SECRET_WHH },
          body: JSON.stringify({ replay_cdr: pid }),
        });
        diag.replay = { statut: rep.status, corps: (await rep.text()).slice(0, 2000) };
      } catch (e: any) { diag.replay = { erreur: String(e).slice(0, 200) }; }
    }
    return if (urlReq2.searchParams.get("taches") === "1") {
        const stT = { etat: etatC }; // 17/12 : réutilise la lecture déjà faite par le diag (pas de 2e lireEtat)
        const liste: any[] = [];
        for (const e of stT.etat?.entreprises || []) for (const a of e.activites || []) {
          if (a.type === "tache" || a.type === "reunion") liste.push({ ent: e.nomCommercial || e.nom, id: e.id, act: a.id, texte: String(a.texte || "").slice(0, 80), echeance: a.echeance || null, heureEche: a.heureEche || null, fait: !!a.fait, auteur: a.auteur || null, maj: a.maj || null, dateISO: a.dateISO || null });
        }
        liste.sort((x, y) => String(y.maj || y.echeance || "").localeCompare(String(x.maj || x.echeance || "")));
        diag.taches = liste.slice(0, 300);
        diag.nbTaches = liste.length;
      }
      return res.status(200).json(diag);
  }

  // ── CLICK-TO-CALL (« 📞 Appeler » du CRM) : POST JSON { action:"appeler",
  // numero, secret } ou GET ?appeler=NUMERO&secret=… . Le jeton API Kavkom reste
  // STRICTEMENT côté serveur (jamais exposé au navigateur, cf. doc Kavkom).
  // Le PBX fait sonner l'extension source (901), puis met en relation avec le
  // numéro appelé — l'appel est enregistré et suit le pipeline webhook normal. ──
  {
    const bodyAppel: any = (req.body && typeof req.body === "object") ? req.body : {};
    const numero = String(bodyAppel.action === "appeler" ? (bodyAppel.numero || "") : (req.query.appeler || "")).replace(/\D/g, "");
    if (numero) {
      const TOKEN_KAV = env.KAVKOM_API_TOKEN || "";
      const DOMAIN_KAV = env.KAVKOM_DOMAIN_UUID || "e21adfda-2b4b-498c-9be1-17285faf95a2";
      const EXT_SRC = env.KAVKOM_SRC_EXT || "901";
      // Secret PUBLIC DÉDIÉ au click-to-call (KAVKOM_CALL_SECRET, publié côté
      // navigateur via VITE_KAVKOM_CALL_SECRET) : différent du secret du webhook
      // (KAVKOM_WEBHOOK_SECRET) qui doit rester PRIVÉ — une valeur VITE_ est
      // lisible dans le bundle navigateur, elle ne peut donc PAS protéger le webhook.
      const SECRET_C2C = env.KAVKOM_CALL_SECRET || "";
      const secretRecu = String(req.query.secret || bodyAppel.secret || "");
      if (!TOKEN_KAV) return res.status(500).json({ ok: false, erreur: "KAVKOM_API_TOKEN manquant côté Vercel (crée un token dans Kavkom : Paramètres API)" });
      if (!SECRET_C2C) return res.status(500).json({ ok: false, erreur: "KAVKOM_CALL_SECRET manquant côté Vercel (même valeur que VITE_KAVKOM_CALL_SECRET)" });
      if (secretRecu !== SECRET_C2C) return res.status(401).json({ ok: false, erreur: "secret invalide" });
      try {
        const rep = await fetch("https://api.kavkom.com/api/pbx/v1/active_call/call", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json", "X-API-TOKEN": TOKEN_KAV },
          body: JSON.stringify({ domain_uuid: DOMAIN_KAV, src: EXT_SRC, destination: numero, auto_answer: "false" }),
        });
        const jk: any = await rep.json().catch(() => ({}));
        if (rep.ok && jk.success !== false) return res.status(200).json({ ok: true, call_uuid: jk.call_uuid || null, src: EXT_SRC, destination: numero });
        return res.status(502).json({ ok: false, erreur: "Kavkom " + rep.status + " : " + String(jk.message || "").slice(0, 200) });
      } catch (e: any) { return res.status(500).json({ ok: false, erreur: String(e).slice(0, 200) }); }
    }
  }

  // ── JOURNAL : trace chaque POST reçu dans la ligne « kavkom-journal » de la
  // table crm_etat (les 50 dernières entrées) — distingue « Kavkom n'a rien
  // envoyé » (journal vide) d'« envoi rejeté 401 » (secret) d'un bug de parsing.
  // Écriture best-effort : si elle échoue, le traitement continue normalement. ──
  const journaliser = async (resultat: string, note: string = ""): Promise<void> => {
    if (!SUP || !KEY) return;
    try {
      const base = SUP.replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
      const h = { apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json" };
      const rl = await fetch(base + "/rest/v1/crm_etat?select=data&id=eq.kavkom-journal", { headers: h });
      const rows: any[] = rl.ok ? await rl.json() : [];
      const ancien = (rows[0] && rows[0].data && Array.isArray(rows[0].data.entrees)) ? rows[0].data.entrees : [];
      const corpsBrut = typeof req.body === "string" ? req.body : (req.body ? JSON.stringify(req.body) : "");
      const entree = { ts: new Date().toISOString(), ip: String((req.headers && (req.headers["x-forwarded-for"] || req.headers["x-real-ip"])) || ""), ct: String((req.headers && req.headers["content-type"]) || ""), taille: corpsBrut.length, corps: corpsBrut.slice(0, 800), resultat, note: String(note).slice(0, 200) };
      await fetch(base + "/rest/v1/crm_etat", { method: "POST", headers: { ...h, Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ id: "kavkom-journal", data: { entrees: [...ancien, entree].slice(-50) } }) });
    } catch (e: any) { console.log("Journal KO:", String(e).slice(0, 120)); }
  };

  // ══════════════════════════ POST : traitement webhook ══════════════════════════
  // ── Vérification du SECRET WEBHOOK : rejet immédiat 401 de tout POST sans le
  // secret attendu (header x-webhook-secret OU ?secret=XXX dans l'URL endpoint
  // configurée chez Kavkom). Le GET de diagnostic reste ouvert. ──
  if (SECRET_WHH) {
    const urlPost = new URL(req.url || "/", "http://localhost");
    const fourni = String((req.headers && req.headers["x-webhook-secret"]) || urlPost.searchParams.get("secret") || "");
    if (fourni !== SECRET_WHH) {
      console.log("POST rejeté : secret webhook invalide ou absent");
      await journaliser("rejet-401", "secret invalide ou absent (header x-webhook-secret OU ?secret=)");
      return res.status(401).json({ ok: false, erreur: "secret webhook invalide" });
    }
  }
  if (!SUP || !KEY) {
    console.log("ERREUR: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY manquantes");
    return res.status(500).json({ ok: false, erreur: "config serveur incomplète" });
  }

  // ── Parsing du corps : DEUX formats Kavkom (JSON CDR / formulaire transcription) ──
  let payload: any = {};
  let formulaire: any = null; // { cdr_uuid, transcription_data } si POST transcription
  const brut: string = typeof req.body === "string" ? req.body : "";
  if (brut && /(^|&)cdr_uuid=/.test(brut)) {
    try {
      const params = new URLSearchParams(brut);
      formulaire = { cdr_uuid: String(params.get("cdr_uuid") || ""), transcription_data: String(params.get("transcription_data") || "") };
    } catch (e: any) { console.log("Formulaire transcription illisible:", String(e).slice(0, 120)); }
  } else if (req.body && typeof req.body === "object" && req.body.cdr_uuid && req.body.transcription_data) {
    // Vercel aurait déjà décodé le formulaire en objet : même traitement
    formulaire = { cdr_uuid: String(req.body.cdr_uuid), transcription_data: String(req.body.transcription_data) };
  }
  // ── CONSTAT PROD (08/12, journal) : Kavkom envoie TOUT en form-urlencoded avec
  // des clés à crochets : cdr[xml_cdr_uuid]=…, call[callId]=…, call[state]=…
  // Vercel décode déjà le corps en objet (clés telles quelles) → on APLATIT en
  // gardant le nom interne (xml_cdr_uuid, direction, state…) pour que la suite
  // du pipeline lise des champs plats. Le JSON (replay, formats futurs) passe
  // aussi. Les clés plates (cdr_uuid, transcription_data) sont conservées. ──
  const aplatir = (o: any): any => {
    const plat: any = {};
    for (const [k, v] of Object.entries(o || {})) {
      const m = /^(?:cdr|call)\[([^\]]+)\]$/.exec(String(k));
      if (m) plat[m[1]] = v; else plat[k] = v;
    }
    return plat;
  };
  if (!formulaire) {
    if (typeof req.body === "string" && req.body.trim()) {
      const s: string = req.body.trim();
      if (s.startsWith("{") || s.startsWith("[")) {
        try { payload = JSON.parse(s); } catch (e) { payload = {}; }
      } else {
        // corps form-urlencoded brut (cdr[...]=…&call[...]=…) non décodé par Vercel
        try { const p: any = {}; new URLSearchParams(s).forEach((v: string, k: string) => { p[k] = v; }); payload = aplatir(p); } catch (e) { payload = {}; }
      }
    } else {
      payload = aplatir(req.body || {});
    }
  }
  console.log("WEBHOOK KAVKOM brut:", formulaire ? ("transcription cdr_uuid=" + formulaire.cdr_uuid + " (" + formulaire.transcription_data.length + " car.)") : JSON.stringify(payload).slice(0, 800));

  const d = payload.data || payload;
  const appelId = formulaire ? String(formulaire.cdr_uuid) : String(d.xml_cdr_uuid ?? d.cdr_uuid ?? payload.replay_cdr ?? Date.now());
  const evt = formulaire ? "transcription" : String(payload.event ?? d.event ?? d.type ?? d.state ?? "").toLowerCase(); // d.state : ringing/active/finished des événements live aplatis

  // ── Événements « live » (callId + state, sans xml_cdr_uuid) et états
  // intermédiaires : bruit, ignorés. Seuls le CDR complet et la transcription
  // déclenchent un traitement. ──
  if (!formulaire && !payload.replay_cdr && (EVENEMENTS_BRUIT.includes(evt) || (!d.xml_cdr_uuid && !d.cdr_uuid))) {
    console.log("Webhook ignoré (événement live sans CDR):", evt, String(d.callId || ""));
    await journaliser("ignore-live", "evt=" + evt + (d.callId ? " callId=" + d.callId : "") + " — champs=" + Object.keys(d).slice(0, 25).join(","));
    return res.status(200).json({ ok: true, ignore: evt || "live" });
  }

  const normeTel = (t: any) => { const x = String(t || "").replace(/\D/g, ""); return x.startsWith("33") && x.length === 11 ? "0" + x.slice(2) : x; };
  // Format d'affichage français : 33698824873 → « 06 98 82 48 73 » (jamais « 33 69 88 24 87 3 »).
  const formaterTelFr = (t: any): string => {
  const d = String(t || "").replace(/\D/g, "");
  const nat = d.startsWith("33") && d.length === 11 ? "0" + d.slice(2) : d;
  if (nat.length === 10 && nat.startsWith("0")) return nat.replace(/(\d{2})(?=\d)/g, "$1 ");
  return String(t || "").trim();
};

  let caller = "";
  let receiver = "";
  let duration = 0;
  let transcription = "";
  let enregistrement = "";

  if (formulaire) {
    // ── POST de transcription (ARRIVE GÉNÉRALEMENT APRÈS le CDR) : le CDR a déjà
    // créé l'activité appel → le chemin « fusion » plus bas la rattache par cdr_uuid,
    // lance l'analyse IA et enrichit la fiche. Si le CDR n'est pas encore passé,
    // l'activité sera créée par le CDR suivant et un replay ?cdr_uuid=…&replay=1
    // récupérera l'analyse. ──
    try {
      const td = JSON.parse(formulaire.transcription_data);
      transcription = extraireTexte(td).slice(0, 60000); // tableau d'objets {transcript} → texte
    } catch (e: any) {
      const brut2 = String(formulaire.transcription_data || "").trim();
      if (brut2.length > 20) transcription = brut2.slice(0, 60000); // repli : valeur texte directe
    }
    await journaliser("transcription", appelId + " (" + transcription.length + " car.)");
    if (!transcription) { console.log("Transcription vide pour", appelId); return res.status(200).json({ ok: true, ignore: "transcription vide" }); }
  } else {
    // ── CDR JSON (fin d'appel) : tous les champs directement dans le webhook ──
    caller = String(d.outside_number ?? d.caller_id_number ?? d.caller_number ?? "");
    receiver = String(d.destination_number ?? d.caller_destination ?? d.destination ?? "");
    duration = Number(d.billsec ?? d.duration ?? 0) || 0; // secondes
    enregistrement = String(d.recording_url ?? d.record_url ?? ""); // URL de l'audio (pas le fichier)
    console.log("CDR Kavkom:", JSON.stringify({ appelId, direction: d.direction, status: d.status, caller, receiver, duration, enregistrement: !!enregistrement }));
    await journaliser("cdr", "dir=" + String(d.direction) + " caller=" + caller + " receiver=" + receiver + " dur=" + duration + " status=" + String(d.status));
  }

  // ── TRANSCRIPTION VOXTRAL : Kavkom n'envoie PAS de transcription IA (Pack Plus
  // = enregistrement seul). On télécharge l'audio du recording_url et on le
  // transcrit via l'API Mistral /v1/audio/transcriptions, puis l'analyse IA
  // habituelle s'enchaîne (résumé, score, scorecard, extraction, tâche auto). ──
  if (!transcription && enregistrement && duration >= 3) {
    try {
      const ra = await fetch(enregistrement);
      const ct = String(ra.headers.get("content-type") || "audio/mpeg").split(";")[0];
      if (!ra.ok || ct.includes("text/html")) {
        await journaliser("audio-ko", "statut " + ra.status + " type=" + ct);
      } else {
        const buf = Buffer.from(await ra.arrayBuffer());
        const ext = ct.includes("wav") ? "wav" : ct.includes("ogg") ? "ogg" : ct.includes("webm") ? "webm" : "mp3";
        const fd = new FormData();
        fd.append("model", "voxtral-mini-transcribe-3");
        fd.append("language", "fr");
        fd.append("file", new Blob([buf], { type: ct }), "appel." + ext);
        const rv = await fetch("https://api.mistral.ai/v1/audio/transcriptions", { method: "POST", headers: { Authorization: "Bearer " + MIST }, body: fd });
        if (rv.ok) {
          const jv: any = await rv.json();
          transcription = String(jv.text || "").slice(0, 60000);
          await journaliser("voxtral", appelId + " (" + transcription.length + " car., " + Math.round(buf.length / 1024) + " Ko)");
        } else {
          await journaliser("voxtral-ko", "statut " + rv.status + " " + (await rv.text()).slice(0, 150));
        }
      }
    } catch (e: any) { await journaliser("voxtral-erreur", String(e).slice(0, 150)); }
  }

  // ── REPLAY (?replay_cdr) : recharge la transcription stockée dans le CRM pour
  // relancer l'analyse IA (utile si Mistral était tombé au 1er passage). ──
  let etatPrecharge: any = null; // replay : évite de relire TOUT l'état une 2e fois (timeouts Vercel)
  if (payload.replay_cdr) {
    try {
      const st = await lireEtat(SUP, KEY);
      etatPrecharge = st.etat;
      let tr = "";
      for (const e of st.etat.entreprises || []) {
        const a = (e.activites || []).find((x: any) => x.appelId === String(payload.replay_cdr));
        if (a) { tr = String(a.transcription || ""); break; }
      }
      if (tr) { transcription = tr; console.log("Replay:", transcription.length, "car. de transcription rechargés depuis le CRM"); }
      else { console.log("Replay: aucune transcription stockée pour", payload.replay_cdr); return res.status(200).json({ ok: false, erreur: "aucune transcription stockée pour cet appel — attends le POST transcription Kavkom" }); }
    } catch (e: any) { console.log("Replay lecture KO:", String(e).slice(0, 120)); }
  }

  // ── Analyse IA par Mistral : analyse commerciale + extraction ──
  let ia: any = {};
  if (MIST && transcription) {
    // L'analyse IA échouait SILENCIEUSEMENT (console.log invisible en prod) : on
    // journalise désormais chaque échec dans kavkom-journal + 1 retry automatique.
    const analyser = async (): Promise<any> => {
      const rm = await fetch("https://api.mistral.ai/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + MIST },
        body: JSON.stringify({
          model: "mistral-small-latest", temperature: 0.2, max_tokens: 4000,
          messages: [
            { role: "system", content: PROMPT_SYSTEME },
            { role: "user", content: transcription.slice(0, 24000) },
          ],
        }),
      });
      if (!rm.ok) return { erreur: "HTTP " + rm.status + " : " + (await rm.text()).slice(0, 150) };
      const jm: any = await rm.json();
      const t: string = (jm.choices && jm.choices[0] && jm.choices[0].message && jm.choices[0].message.content) || "";
      const m2 = t.match(/\{[\s\S]*\}/);
      if (!m2) return { erreur: "pas de JSON : " + t.slice(0, 150) };
      try {
        const j: any = JSON.parse(m2[0]);
        // Mistral emballe parfois sa réponse dans une clé de trop (ex. vu en prod :
        // {"PERSPECTIVE":{"resume":"…","sentiment":…}}) → resume introuvable au 1er
        // niveau. Si « resume » est absent mais qu'une unique clé contient un
        // objet, on déballe l'enveloppe.
        if (!j.resume && !j.erreur && j && typeof j === "object") {
          const cles = Object.keys(j).filter((k) => j[k] && typeof j[k] === "object");
          if (cles.length === 1) return j[cles[0]];
        }
        return j;
      } catch (e: any) { return { erreur: "JSON illisible : " + t.slice(0, 150) }; }
    };
    try {
      ia = await analyser();
      if (!ia || ia.erreur) {
        await journaliser("mistral-ko-1", String((ia && ia.erreur) || "?").slice(0, 200));
        ia = await analyser(); // 2e tentative (429/quota ponctuel…)
      }
      if (!ia || ia.erreur) {
        await journaliser("mistral-ko-2", String((ia && ia.erreur) || "?").slice(0, 200));
        ia = {};
      } else if (!ia.resume) {
        await journaliser("mistral-sans-resume", JSON.stringify(ia).slice(0, 200));
      } else {
        await journaliser("mistral-ok", String(ia.resume).slice(0, 100));
      }
    } catch (e: any) { await journaliser("mistral-erreur", String(e).slice(0, 200)); ia = {}; }
  }

  // ── Lecture de l'état du CRM (service role : contourne la RLS, côté serveur uniquement) ──
  const sbH: any = { apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json" };
  let etat: any = null;
  try {
    try { etat = etatPrecharge || (await lireEtat(SUP, KEY)).etat; }
    catch (e1: any) { console.log("lecture crm_etat tentative 2:", String(e1).slice(0, 150)); etat = (await lireEtat(SUP, KEY)).etat; }
  }
  catch (e: any) { await journaliser("erreur-lecture", String(e).slice(0, 150)); return res.status(500).json({ ok: false, erreur: "supabase_lecture", detail: String(e).slice(0, 200) }); }
  if (!etat) return res.status(200).json({ ok: true, note: "base CRM vide, appel ignoré" });

  // ── Remplissage automatique de la fiche (uniquement champs vides, valeurs normalisées) ──
  const extr: any = (ia && ia.extraction && typeof ia.extraction === "object") ? ia.extraction : {};
  // Garde-fou : « U'mob » (ou une variante entendue par la transcription : Youmab, UMAB…) est NOTRE société — jamais le nom du client/prospect.
  const estNomUmob = (s: any): boolean => ["umob", "youmab", "umab", "youmob", "yumob", "umov"].includes(String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z]/g, ""));
  const appliquerExtraction = (e: any, a: any): boolean => {
    let m = false;
    // ✨ Marqueur de provenance : chaque champ que l'IA remplit ci-dessous est
    // tracé dans e.champsIA (champ → date de l'appel) pour que la fiche
    // entreprise affiche l'icône ✨. Une édition manuelle dans le CRM retire
    // le marqueur (la main humaine prime).
    const marquerIA = (champ: string) => {
      if (!e.champsIA || typeof e.champsIA !== "object") e.champsIA = {};
      if (!e.champsIA[champ]) e.champsIA[champ] = String(a.dateISO || "");
      m = true;
    };
    if (extr.nomEntreprise && !estNomUmob(extr.nomEntreprise) && (!e.nom || /^Appel /.test(e.nom))) { e.nom = String(extr.nomEntreprise).slice(0, 120); m = true; marquerIA("nom"); }
    if (estNomUmob(extr.nomEntreprise)) console.log("nomEntreprise ignoré : c'est U'mob (notre société), pas le client");
    if (extr.ville && !e.ville) { e.ville = String(extr.ville).slice(0, 80); m = true; marquerIA("ville"); }
    if (extr.secteur && !e.secteur) { e.secteur = String(extr.secteur).slice(0, 80); m = true; marquerIA("secteur"); }
    if (extr.franchiseur && !e.franchiseur) {
      const fv = String(extr.franchiseur).trim();
      if (OPTIONS_FRANCHISEUR.includes(fv)) { e.franchiseur = fv; m = true; marquerIA("franchiseur"); }
    }
    if (extr.activite && !e.activite) {
      const av = String(extr.activite).trim();
      if (OPTIONS_ACTIVITE.includes(av)) { e.activite = av; m = true; marquerIA("activite"); }
    }
    if (extr.modeLivraison && !e.modeLivraison) {
      const mv = String(extr.modeLivraison).trim();
      if (OPTIONS_MODE_LIVRAISON.includes(mv)) { e.modeLivraison = mv; m = true; marquerIA("modeLivraison"); }
    }
    if (extr.besoin) {
      // UNE seule ligne "Besoin exprimé" par fiche : les replays de l'analyse produisent
      // des variantes quasi identiques du même besoin — on REMPLACE, on n'accumule jamais.
      const ligne = "Besoin exprimé (appel du " + (a.dateISO || "") + ") : " + String(extr.besoin).slice(0, 300);
      const autres = String(e.notes || "").split("\n").filter((l: string) => !l.startsWith("Besoin exprimé (") && l.trim());
      const nouvelles = autres.length ? autres.join("\n") + "\n" + ligne : ligne;
      if (String(e.notes || "") !== nouvelles) { e.notes = nouvelles; m = true; }
    }
    // ✨ RATTRAPAGE RÉTROACTIF (utile au replay d'un appel traité AVANT la
    // fonctionnalité ✨) : un champ DÉJÀ rempli dont la valeur correspond à
    // l'extraction reçoit son marqueur sans être modifié — c'est l'analyse
    // qui l'avait rempli à l'époque. Comparaison insensible à la casse ; on
    // ne touche JAMAIS à la valeur (une édition manuelle retire le ✨).
    // Comparaison tolérante : insensible casse/accents, contenu entre
    // parenthèses ignoré (l'IA extrait « Argentré (95) » alors que la fiche
    // dit « Argentré »), espaces normalisés. Pour la ville on accepte aussi
    // l'inclusion (l'un contient l'autre) : gère « Argentré » vs « Argentré
    // (95) » APRÈS le retrait des parenthèses, ou « Lyon » vs « Lyon 3e ».
    const epur2 = (s: any) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
    const retroIA = (champ: string, actuel: any, extrait: any, maxLen: number, contient = false) => {
      const v = String(extrait || "").trim().slice(0, maxLen);
      if (!v || !actuel) return;
      const a = epur2(actuel); const b = epur2(v);
      if (a === b || (contient && (a.includes(b) || b.includes(a)))) marquerIA(champ);
    };
    retroIA("nom", e.nom, (!estNomUmob(extr.nomEntreprise) && extr.nomEntreprise) || "", 120);
    retroIA("ville", e.ville, extr.ville, 80, true);
    retroIA("secteur", e.secteur, extr.secteur, 80);
    retroIA("franchiseur", e.franchiseur, extr.franchiseur, 80);
    retroIA("activite", e.activite, extr.activite, 80);
    retroIA("modeLivraison", e.modeLivraison, extr.modeLivraison, 80);
    return m;
  };
  const gererContactExtrait = (cible: any, a: any): boolean => {
    if (!(extr.prenom || extr.nom)) return false;
    if (estEquipe(extr.prenom, extr.nom)) { console.log("Contact extrait ignoré : membre de l'équipe U'mob (" + extr.prenom + " " + extr.nom + ")"); return false; }
    const tel = a.numeroAppel || "";
    const telN = (t: string) => String(t || "").replace(/\D/g, "");
    const existant = (etat.contacts || []).find((c: any) => telN(c.tel) && telN(c.tel) === telN(tel));
    if (existant) {
      let m = false;
      if (extr.prenom && !existant.prenom) { existant.prenom = String(extr.prenom).slice(0, 60); m = true; }
      if (extr.nom && !existant.nom) { existant.nom = String(extr.nom).slice(0, 60); m = true; }
      if (extr.role && !existant.role) { existant.role = String(extr.role).slice(0, 80); m = true; }
      if (extr.email && String(extr.email).includes("@") && !existant.email) { existant.email = String(extr.email).slice(0, 120); m = true; }
      if (!(existant.entrepriseIds || []).includes(cible.id)) { existant.entrepriseIds = [...(existant.entrepriseIds || []), cible.id]; m = true; }
      a.contactId = existant.id;
      return m;
    }
    const nc: any = {
      id: "c" + Date.now(),
      prenom: String(extr.prenom || "").slice(0, 60),
      nom: String(extr.nom || "").slice(0, 60),
      role: String(extr.role || "").slice(0, 80),
      email: String(extr.email || "").slice(0, 120),
      tel, entrepriseIds: [cible.id],
    };
    (etat.contacts = etat.contacts || []).push(nc);
    a.contactId = nc.id;
    return true;
  };

  // ── Tâche CRM automatique : transforme l'action recommandée en tâche planifiée ──
  // Autonome : ses propres date/dateISO (p2/date/dateISO principaux sont déclarés plus bas,
  // et ce helper est aussi appelé dans le chemin "fusion" AVANT leur déclaration)
  const creerTacheSuivante = (ent: any, a: any): boolean => {
    const actionTxt = String(ia.action || "").trim();
    if (!actionTxt || actionTxt.length < 5 || !ent) return false;
    // pas de doublon : une seule tâche par appel
    if ((ent.activites || []).some((x: any) => x.tacheDepuisAppel === appelId)) return false;
    let delai = Number(ia.delaiJours);
    if (!Number.isFinite(delai) || delai < 1 || delai > 14) delai = 2;
    const n = new Date();
    const q2 = (x: number) => (x < 10 ? "0" : "") + x;
    const ech = new Date(Date.now() + delai * 86400000);
    const nP = n.toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" }).split("-").map(Number); // heure de Paris (Vercel tourne en UTC)
    const echP = ech.toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" }).split("-").map(Number);
    const tache: any = {
      date: n.toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hour12: false }),
      dateISO: q2(nP[2]) + "/" + q2(nP[1]) + "/" + nP[0],
      heure: n.toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hour12: false }),
      type: "tache",
      echeance: q2(echP[2]) + "/" + q2(echP[1]) + "/" + echP[0],
      texte: "✅ " + actionTxt.slice(0, 300) + " (suggérée par l'IA après l'appel)",
      tacheDepuisAppel: appelId,
    };
    if (a.contactId) tache.contactId = a.contactId;
    ent.activites = [a, tache, ...(ent.activites || []).filter((x: any) => x !== a)];
    return true;
  };

  // ── Appel manqué / message vocal : la relance IA dépend d'une transcription
  // de CONVERSATION. Si personne n'a décroché (duration 0) ou si seul un
  // message vocal court a été laissé (transcription vide), aucune tâche ne
  // serait créée — c'est pourtant LE cas où il faut rappeler. On crée donc
  // automatiquement une tâche « 🔁 Rappeler » à J+1, avec le même anti-doublon
  // (tacheDepuisAppel) : si l'IA en crée une plus tard via la transcription,
  // elle ne doublera pas. ──
  const creerTacheRappelManque = (ent: any, a: any, motif: string): boolean => {
    if (!ent) return false;
    if ((ent.activites || []).some((x: any) => x.tacheDepuisAppel === appelId)) return false;
    const q3 = (x: number) => (x < 10 ? "0" : "") + x;
    const ech = new Date(Date.now() + 86400000); // rappel à J+1 : un message vocal se rappelle vite
    const echP = ech.toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" }).split("-").map(Number);
    const tache: any = {
      date: "auj.", dateISO: a.dateISO, heure: a.heure, type: "tache",
      echeance: q3(echP[2]) + "/" + q3(echP[1]) + "/" + echP[0],
      texte: "🔁 Rappeler " + (a.numeroAppel || "le client") + " (" + motif + " le " + a.dateISO + " à " + a.heure + ")",
      tacheDepuisAppel: appelId,
    };
    if (a.contactId) tache.contactId = a.contactId;
    ent.activites = [tache, ...(ent.activites || [])];
    return true;
  };

  // ── L'appel est-il déjà consigné ? Oui → FUSION de l'enrichissement tardif ──
  let deja: any = null;
  for (const e of etat.entreprises || []) {
    const a = (e.activites || []).find((x: any) => x.appelId === appelId);
    if (a) { deja = { entreprise: e, activite: a }; break; }
  }
  if (deja) {
    const a = deja.activite;
    // une transcription déjà stockée sous forme "un mot par ligne" est un artefact
    // de l'ancien extracteur → on la considère comme absente pour la remplacer
    const lignes = String(a.transcription || "").split("\n");
    const garbage = a.transcription && lignes.length >= 30 && lignes.every((l: string) => l.trim().split(/\s+/).length <= 3);
    if (garbage) delete a.transcription;
    let modifie = false;
    // transcription : on remplit si absente, et on REMPLACE si la nouvelle est plus
    // complète (appel long : le 1er événement peut stocker une transcription
    // PARTIELE que l'événement tardif (summary/record_available) doit écraser)
    if (transcription && (!a.transcription || transcription.length > String(a.transcription).length)) { a.transcription = transcription; modifie = true; }
    if (enregistrement && !a.urlEnregistrement) { a.urlEnregistrement = enregistrement; modifie = true; }
    // L'analyse IA REMPLACE systématiquement : un replay avec la transcription
    // complète doit écraser le résumé/score générés sur une version partielle.
    if (ia.resume) { a.resumeIA = String(ia.resume) + (ia.action ? " → Action recommandée : " + ia.action : ""); modifie = true; }
    if (ia.sentiment) { a.sentiment = String(ia.sentiment); modifie = true; }
    if (ia.sujets) { a.sujets = String(ia.sujets); modifie = true; }
    if (typeof ia.score === "number") { a.scoreIA = Math.min(5, Math.max(1, Math.round(ia.score))); modifie = true; }
    if (ia.scorecard && typeof ia.scorecard === "object") { a.scorecard = ia.scorecard; modifie = true; }
    if (ia.voicemail && (a.scorecard || a.scoreIA)) { delete a.scorecard; delete a.scoreIA; modifie = true; }
    if (duration && !a.dureeAppel) { a.dureeAppel = Math.max(1, Math.round(duration / 60)) + " min"; modifie = true; }
    const tacheCreeeFusion = false; // pas de tâche auto (choix Corentin 08/12) — relance manuelle depuis la timeline
    const enrichi = appliquerExtraction(deja.entreprise, a) || gererContactExtrait(deja.entreprise, a) || modifie || tacheCreeeFusion;
    if (!enrichi) return res.status(200).json({ ok: true, note: "rien de neuf", appelId });
    let wsOk = true, wsStatut = 0;
    try { await ecrireEtat(SUP, KEY, etat); } catch (e: any) { wsOk = false; wsStatut = 500; console.log("ecriture shards KO:", String(e).slice(0, 200)); }
    if (!wsOk) { await journaliser("erreur-ecriture-fusion", String(appelId) + " " + String((arguments as any) || "")); return res.status(500).json({ ok: false, erreur: "supabase_ecriture", statut: wsStatut }); }
    await journaliser("ecrit-fusion", appelId);
    console.log("Fusion enrichissement appel", appelId, "ok");
    return res.status(200).json({ ok: true, fusion: true, transcription: !!transcription, ficheEnrichie: true, tacheCreee: tacheCreeeFusion });
  }


  // ── Sens de l'appel + numéro client ──
  const dirBrute = String(d.direction ?? "").toLowerCase();
  const notreNumero = NOS_NUMEROS.find((n) => n === normeTel(receiver) || n === normeTel(caller));
  // direction Kavkom : 'inbound'/'outbound' (ou variantes). Repli : nos numéros, sinon entrant par défaut.
  const entrant: boolean = dirBrute ? !/out|sortant/.test(dirBrute) : (notreNumero ? normeTel(receiver) === notreNumero : true);
  const numeroClient: string = entrant ? (caller || receiver) : (receiver || caller);

  if (normeTel(numeroClient).length < 6 && !transcription) {
    console.log("Appel", appelId, "ignoré : ni numéro ni transcription disponible");
    return res.status(200).json({ ok: true, ignore: "données insuffisantes", evt });
  }
  // ── Rattachement à l'entreprise (matching par numéro, tolérant aux formats) ──
  const qc = normeTel(numeroClient);
  let entreprise: any = null;
  let contactId: string | undefined;
  if (qc.length >= 6) {
    for (const e of etat.entreprises || []) {
      const et = normeTel(e.tel);
      if (et && (et === qc || et.includes(qc) || qc.includes(et))) { entreprise = e; break; }
      const ct = (etat.contacts || []).find((c: any) => (c.entrepriseIds || []).includes(e.id) && (() => { const ctn = normeTel(c.tel); return ctn && (ctn === qc || ctn.includes(qc) || qc.includes(ctn)); })());
      if (ct) { entreprise = e; contactId = ct.id; break; }
    }
  }

  // ── Construction de l'activité (mêmes champs que le front) ──
  const now = new Date();
  const p2 = (n: number) => (n < 10 ? "0" : "") + n;
  const nowP = now.toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" }).split("-").map(Number); // heure de Paris (Vercel tourne en UTC)
  const dateISO = p2(nowP[2]) + "/" + p2(nowP[1]) + "/" + nowP[0];
  const heureTxt = now.toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hour12: false });
  // `date` : libellé court « auj. » (convention du front) ; la VRAIE date de
  // réalisation vit dans dateISO (jj/mm/aaaa) — ne jamais stocker l'heure ici.
  const date = "auj.";
  const dureeTxt = duration ? Math.max(1, Math.round(duration / 60)) + " min" : "";
  const sens = entrant ? "entrant" : "sortant";
  const numAffiche = formaterTelFr(numeroClient);
  const extAppel = String(d.referenced_extension ?? d.caller_extension ?? (String(d.direction || "").toLowerCase() === "inbound" ? (d.destination_number ?? "") : "")).replace(/\D/g, "");
  // 16/12 : tant que tous les appels passent par une seule ligne, on attribue tout à KAVKOM_AUTEUR_DEFAUT (marine.leca@umob.fr par défaut). Quand les extensions perso existeront, EXT_AUTEUR gagnera.
  const AUTEUR_DEFAUT = (env.KAVKOM_AUTEUR_DEFAUT || "marine.leca@umob.fr").trim().toLowerCase();
  const auteurAppel = EXT_AUTEUR.get(extAppel) || (AUTEUR_DEFAUT || undefined);
  if (auteurAppel) console.log("Appel attribué à", auteurAppel, "via extension", extAppel);
  const act: any = {
    date, dateISO, heure: heureTxt, type: "appel", appelId, auteur: auteurAppel,
    texte: "📞 Appel " + sens + (numeroClient ? (entrant ? " de " : " vers ") + numAffiche : "") + (dureeTxt ? " · " + dureeTxt : "") + (duration === 0 ? " · appel sans réponse" : "") + (transcription ? "" : " (transcription en attente)"),
    numeroAppel: formaterTelFr(numeroClient), directionAppel: sens, dureeAppel: dureeTxt,
  };
  if (contactId) act.contactId = contactId;
  if (ia.resume) act.resumeIA = String(ia.resume) + (ia.action ? " → Action recommandée : " + ia.action : "");
  if (ia.sentiment) act.sentiment = String(ia.sentiment);
  if (ia.scorecard && typeof ia.scorecard === "object") act.scorecard = ia.scorecard;
  if (ia.sujets) act.sujets = String(ia.sujets);
  if (typeof ia.score === "number" && ia.score >= 1) act.scoreIA = Math.min(5, Math.max(1, Math.round(ia.score)));
  if (transcription) act.transcription = transcription;
  if (enregistrement) act.urlEnregistrement = enregistrement;

  let cree: boolean = false;
  if (entreprise) {
    entreprise.activites = [act, ...(entreprise.activites || [])];
  } else if (normeTel(numeroClient).length >= 6) {
    const id = "e" + now.getTime();
    (etat.entreprises = etat.entreprises || []).push({
      id, nom: "Appel " + (numAffiche || "inconnu"), nomCommercial: "", secteur: "", ville: "", site: "",
      tel: formaterTelFr(numeroClient), franchiseur: "", modeLivraison: "", activite: "", statut: "Suspect",
      notes: "Fiche créée automatiquement par un appel Kavkom " + sens + " non identifié dans le CRM. À qualifier (vérifier l'entreprise derrière ce numéro).",
      activites: [act], pack: "", dateDebut: "", dateFin: "", nbVehicules: "", contratLocam: "",
      immatriculations: "", modeles: [], contrats: [], risque: "",
    });
    entreprise = (etat.entreprises || []).find((e: any) => e.id === id);
    cree = true;
  }

  let ficheModifiee = false;
  let tacheCreee = false;
  if (entreprise) {
    // Choix Corentin (08/12) : PLUS AUCUNE tâche auto (ni IA ni rappel manqué) —
    // la relance se crée à la main depuis le bouton « 🔁 » de la carte d'appel
    // (menu consigné : échéance, contact, deal). La reco IA reste visible dans
    // le résumé (« → Action recommandée : … ») à titre de suggestion.
    tacheCreee = false;
    ficheModifiee = appliquerExtraction(entreprise, act) || gererContactExtrait(entreprise, act);
    if (ficheModifiee) console.log("Fiche enrichie automatiquement:", entreprise.nom);
  }

  try { await ecrireEtat(SUP, KEY, etat); }
  catch (e: any) { console.log("Ecriture Supabase KO:", String(e).slice(0, 200)); await journaliser("erreur-ecriture-nouveau", appelId + " " + String(e).slice(0, 120)); return res.status(500).json({ ok: false, erreur: "supabase_ecriture", statut: 500 }); }
  await journaliser("ecrit-nouveau", "entreprise=" + (entreprise ? entreprise.nom : "?") + " cree=" + cree);
  return res.status(200).json({ ok: true, entreprise: entreprise ? entreprise.nom : "aucun rattachement", cree, ficheEnrichie: ficheModifiee, tacheCreee, sentiment: ia.sentiment || null, score: act.scoreIA || null, transcriptionRecue: !!transcription });
}
