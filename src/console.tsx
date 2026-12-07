import React, { useMemo, useState } from "react";

// Cartes « relance renouvellement » : le retour consigné vit dans le texte
// de la tâche derrière le séparateur ‖ (« …‖retour »).
const couperRetour = (texte?: string): { principal: string; retour: string } => {
  const t = texte || "";
  const i = t.indexOf("‖");
  return i >= 0 ? { principal: t.slice(0, i), retour: t.slice(i + 1).trim() } : { principal: t, retour: "" };
};

/* ══════════════════════════════════════════════════════════════════════════
   CONSOLE MANAGER — POSTE DE COMMANDEMENT (façon Modjo manager view).
   Vue réservée à Corentin (onglet visible uniquement pour
   corentin.surand@umob.fr). Le manager pilote SON ÉQUIPE (dont lui-même,
   qui passe aussi des appels). 100 % ALIMENTÉE PAR LE CRM : entreprises,
   deals, contacts et activités d'appel (webhook RingOver → analyse Mistral).
   RÈGLE ANTI-INVENTION : aucun champ déduit, aucune donnée fictive —
   Léa/Tom de la maquette ne sont PAS en prod ; les futurs commerciaux
   apparaîtront automatiquement dès que leurs appels seront attribués
   (champ commercial sur l'activité, alimenté par les comptes RingOver).
   Scoring souple version téléphone : type d'appel auto, critères non
   applicables N/A exclus de la moyenne, notes ajustables par le manager,
   grille visible par tous.
   ══════════════════════════════════════════════════════════════════════════ */

// Types minimaux (l'état réel vient d'App.tsx — on ne lit que ces champs).
interface ActiviteC {
  date: string; texte: string; type?: string; echeance?: string; dateISO?: string; heure?: string;
  resumeIA?: string; sentiment?: string; sujets?: string; scoreIA?: number;
  transcription?: string; urlEnregistrement?: string; directionAppel?: string; dureeAppel?: string;
  appelId?: string; commercial?: string; auteur?: string; faitType?: string;
  scorecard?: { [k: string]: { note: number; j: string } };
}
interface EntrepriseC {
  id: string; nom: string; nomCommercial?: string; secteur: string; ville: string; statut: string;
  tel: string; franchiseur: string; modeLivraison: string; nbVehicules: string; modeles?: string[];
  activites: ActiviteC[];
  devisHistorique?: DevisC[];
}
// Devis archivé sur une fiche entreprise (source : module Devis « 💾 Sauvegarder
// sur la fiche »). Mêmes champs que DevisArchive de devis.tsx — on ne lit que ceux-ci.
interface DevisC {
  id: string; dateFr: string; statut?: "enregistre" | "envoye" | "accepte";
  dateEnvoiFr?: string; dateRelanceFr?: string; dateAcceptationFr?: string;
  resume?: { numOffre?: string; commercial?: string; nbChassis?: number; loyerMensuelHT?: number; duree?: number };
}
interface DealC { id: string; titre: string; entrepriseId: string; montant: number; etape: string; auteur?: string }
interface ContactC { id: string; prenom: string; nom: string; entrepriseIds: string[]; tel: string; email: string }
interface EtatConsole { entreprises: EntrepriseC[]; deals: DealC[]; contacts: ContactC[] }

/* ————— UI de base (l'app n'a pas shadcn) ————— */
const Card = ({ children, className = "", style }: any) => (
  <div className={"rounded-2xl border border-slate-200 bg-white p-4 shadow-sm " + className} style={style}>{children}</div>
);
const Etoiles = ({ score }: { score: number }) => (
  <span className="text-amber-500 tracking-tight text-sm">{"★".repeat(Math.max(0, Math.min(5, Math.round(score))))}<span className="text-slate-200">{"★".repeat(5 - Math.max(0, Math.min(5, Math.round(score))))}</span></span>
);
const badgeSentiment = (s?: string) => {
  if (!s) return <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-500">non analysé</span>;
  const n = s.toLowerCase();
  const ok = n.includes("posi");
  const ko = n.includes("nega") || n.includes("nég");
  return (
    <span className={"rounded-full px-2 py-0.5 text-[10px] font-semibold " + (ok ? "bg-emerald-50 text-emerald-700" : ko ? "bg-rose-50 text-rose-700" : "bg-slate-100 text-slate-600")}>{s}</span>
  );
};
const negatif = (a: ActiviteC) => (a.sentiment || "").toLowerCase().includes("nega") || (a.sentiment || "").includes("nég");

/* ————— Scorecard Plan de vente U'mob, version téléphone (7 critères du
   référentiel fourni par Corentin : accueil, découverte flotte & coûts,
   décisionnaire, comparatif, jamais le prix avant les 4 validations,
   objections sans confrontation, prochaine étape datée). Notée 0/1/2 par
   l'IA sur chaque appel — jamais déduite localement. ————— */
const CRITERES: [string, string][] = [
  ["accueil", "1. Accueil & cadre de l'appel"],
  ["decouverte", "2. Découverte flotte & coûts"],
  ["decisionnaire", "3. Décisionnaire & timing identifiés"],
  ["comparatif", "4. Comparatif systématique (thermique / concurrent / ancienne génération)"],
  ["prix", "5. Jamais le prix avant les 4 validations (offre / maintenance / produit / 48 mois)"],
  ["objections", "6. Objections sans confrontation"],
  ["prochaineEtape", "7. Prochaine étape datée (qualifier + booker le RDV terrain)"],
];

/* ————— SCORING SOUPLE VERSION TÉLÉPHONE —————
   Chaque appel a un TYPE (prospection à froid / demande entrante / 1er contact /
   suivi / renouvellement) détecté automatiquement depuis le sens de l'appel et
   le résumé IA. Un critère NON APPLICABLE au type d'appel passe N/A (note -1) :
   il est EXCLU de la moyenne — jamais compté 0 (un suivi de 1 min n'est pas
   noté sur la découverte). Le manager peut ajuster chaque note d'un clic
   (0 → 1 → 2 → N/A) : son jugement prime sur l'IA. */
type TypeAppel = "prospection" | "entrant" | "premier" | "suivi" | "renouvellement";
type NoteFlexible = 0 | 1 | 2 | -1; // -1 = N/A

const TYPE_LABEL: Record<TypeAppel, string> = {
  prospection: "🧭 Prospection à froid",
  entrant: "📥 Demande entrante",
  premier: "📞 1er contact",
  suivi: "🔁 Suivi",
  renouvellement: "🔄 Renouvellement",
};

const typeAuto = (a: ActiviteC): TypeAppel => {
  const t = ((a.resumeIA || "") + " " + (a.sujets || "") + " " + (a.texte || "")).toLowerCase();
  const sens = (a.directionAppel || "").toLowerCase();
  if (/renouvel|fin de contrat/.test(t)) return "renouvellement";
  if (/suivi|rappel|confirmons|comme convenu|vérifie|verifie/.test(t)) return "suivi";
  if (sens.includes("entrant") || /demande de|nous appelle|il nous contacte|suite à|suite au|vu votre|recommandation/.test(t)) return "entrant";
  if (/premier contact|prise de contact|nous nous présentons|prospection/.test(t)) return "prospection";
  return "premier";
};

/* Applicabilité des critères selon le type d'appel. */
const APPLICABILITE: Record<TypeAppel, Record<string, boolean>> = {
  prospection: { accueil: true, decouverte: true, decisionnaire: true, comparatif: true, prix: true, objections: true, prochaineEtape: true },
  entrant: { accueil: true, decouverte: true, decisionnaire: true, comparatif: true, prix: true, objections: true, prochaineEtape: true },
  premier: { accueil: true, decouverte: true, decisionnaire: true, comparatif: true, prix: true, objections: true, prochaineEtape: true },
  suivi: { accueil: true, decouverte: false, decisionnaire: false, comparatif: false, prix: true, objections: true, prochaineEtape: true },
  renouvellement: { accueil: true, decouverte: true, decisionnaire: true, comparatif: false, prix: true, objections: true, prochaineEtape: true },
};

/* Le prix : N/A s'il n'est pas abordé dans l'appel (souplesse téléphone). */
const prixAborde = (a: ActiviteC) => /prix|€|euros|loyer|par mois|combien/i.test((a.sujets || "") + " " + (a.transcription || ""));

/* Ajustements du manager, persistés dans le navigateur (clé par appel). */
const CLE_ADJ = "umob-console-ajustements";
type Ajustements = Record<string, Record<string, NoteFlexible>>; // { cléAppel: { critère: note } }
const cleAppel = (a: ActiviteC) => a.appelId || a.texte || (a.dateISO || "") + (a.heure || "");
const lireAjustements = (): Ajustements => { try { return JSON.parse(localStorage.getItem(CLE_ADJ) || "{}"); } catch { return {}; } };

const noteEffective = (a: ActiviteC, cle: string, adj?: Ajustements): NoteFlexible => {
  const aj = adj?.[cleAppel(a)]?.[cle];
  if (aj !== undefined) return aj;
  return ((a.scorecard?.[cle]?.note ?? 0) as NoteFlexible);
};
const estApplicable = (a: ActiviteC, cle: string, adj?: Ajustements): boolean => {
  if (noteEffective(a, cle, adj) === -1) return false; // N/A posé par le manager
  if (!APPLICABILITE[typeAuto(a)][cle]) return false; // N/A par type d'appel
  if (cle === "prix" && !prixAborde(a)) return false; // prix non abordé → N/A
  return true;
};
/* Score d'un appel : moyenne /2 sur les seuls critères applicables. */
const scoreFlexible = (a: ActiviteC, adj?: Ajustements): number | null => {
  const notes = CRITERES.filter(([k]) => estApplicable(a, k, adj)).map(([k]) => noteEffective(a, k, adj));
  if (!notes.length) return null;
  return Math.round((notes.reduce((x, y) => x + y, 0) / notes.length) * 10) / 10;
};
const etoilesFlexibles = (a: ActiviteC, adj?: Ajustements) => {
  if (!a.scorecard) return a.scoreIA ?? null;
  const sc = scoreFlexible(a, adj);
  return sc === null ? (a.scoreIA ?? null) : Math.max(0, Math.min(5, Math.round((sc / 2) * 5)));
};
const EtoilesFlex = ({ a, adj }: { a: ActiviteC; adj?: Ajustements }) => {
  const n = etoilesFlexibles(a, adj);
  return n == null ? null : <Etoiles score={n} />;
};
const BadgeType = ({ a }: { a: ActiviteC }) => (
  <span className="rounded-full border border-slate-200 px-2 py-0.5 text-[9.5px] font-bold text-slate-500">{TYPE_LABEL[typeAuto(a)]}</span>
);

/* ————— ÉQUIPE ————— Le manager EST dans l'équipe (carte « MOI », avec ses
   propres appels). RÈGLE ANTI-INVENTION : aucun membre fictif. Pour l'instant
   tous les appels du CRM sont ceux de Corentin (seule ligne existante) ;
   les futurs commerciaux apparaîtront automatiquement ici dès que le champ
   « commercial » sera alimenté sur leurs appels (comptes RingOver). */
interface Membre { id: string; nom: string; role: string; initiales: string; moi: boolean }
/* Collaborateurs CONNUS de l'équipe : un compte CRM = une carte, même sans
   appel — les compteurs reflètent alors des données réelles (zéro invention).
   L'email (champ « auteur » posé automatiquement par le CRM à la création
   d'une activité/tâche/deal) identifie qui a agi. */
const EQUIPE: Record<string, Membre> = {
  corentin: { id: "corentin", nom: "Corentin Surand", role: "Manager · passe aussi des appels", initiales: "CS", moi: true },
  nicolas: { id: "nicolas", nom: "Nicolas Surand", role: "Commercial · U'mob", initiales: "NS", moi: false },
};
const MOI: Membre = EQUIPE.corentin;
const EMAIL_EQUIPE: Record<string, string> = { "corentin.surand@umob.fr": "corentin", "nicolas.surand@umob.fr": "nicolas" };
/* Commercial d'une activité : champ « commercial » (lignes RingOver) sinon
   l'email « auteur » du CRM, sinon le manager (appels webhook non signés). */
const commercialDe = (a: ActiviteC) => {
  const c = (a.commercial || "").trim().toLowerCase();
  if (c) return c;
  return EMAIL_EQUIPE[(a.auteur || "").trim().toLowerCase()] || "corentin";
};
/* Commercial d'un deal : email « auteur » posé par le CRM à la création,
   sinon le manager (règle cohérente avec les appels : jamais d'invention). */
const commercialDeal = (de: { auteur?: string }) => EMAIL_EQUIPE[(de.auteur || "").trim().toLowerCase()] || "corentin";
const membresEquipe = (acts: { a: ActiviteC }[]): Membre[] => {
  const ids = new Set(["corentin", ...acts.map(({ a }) => commercialDe(a)).filter((x) => x !== "corentin")]);
  const membres = [...ids].map((id) => EQUIPE[id] ?? { id, nom: id, role: "Commercial · détecté via RingOver", initiales: id.slice(0, 2).toUpperCase(), moi: false });
  membres.sort((a, b) => (a.moi ? -1 : b.moi ? 1 : a.nom.localeCompare(b.nom, "fr")));
  return membres;
};
const prenomDe = (id: string, membres: Membre[]) => {
  const m = membres.find((x) => x.id === id);
  return !m ? id : m.moi ? "Moi" : m.nom.split(" ")[0];
};

/* ————— PLAYLISTS (best practices de l'équipe) ————— artefacts du manager,
   persistés dans son navigateur. Items = extraits d'appels RÉELS du CRM. */
interface ItemPlaylist { cle: string; titre: string }
interface Playlist { id: string; nom: string; items: ItemPlaylist[] }
const CLE_PL = "umob-console-playlists";
const lirePlaylists = (): Playlist[] => { try { const p = JSON.parse(localStorage.getItem(CLE_PL) || "[]"); return Array.isArray(p) ? p : []; } catch { return []; } };

/* ————— GRILLE DE SCORING (onglet, visible manager ET collaborateurs) ————— */
const GRILLE: { type: TypeAppel; titre: string; sous: string; lignes: [string, string][] }[] = [
  {
    type: "prospection", titre: "🧭 Prospection à froid", sous: "Sortant vers un suspect qui ne connaît pas U'mob — objectif : qualifier + booker le RDV terrain.",
    lignes: [
      ["1. Accueil & cadre", "Bris de glace, présentation U'mob et du motif clairement dès l'ouverture."],
      ["2. Découverte flotte & coûts", "Tentative de découverte même brève : nb scooters, essence €/mois, pannes. Si le client coupe, l'effort compte."],
      ["3. Décisionnaire & timing", "Avoir le bon interlocuteur OU identifier qui décide."],
      ["4. Comparatif systématique", "N/A possible : si la flotte n'a pas pu être identifiée au téléphone, ce critère ne peut pas être honoré — pas de punition."],
      ["5. Jamais le prix avant les 4 validations", "Règle d'or. N/A si le prix n'est pas abordé dans l'appel."],
      ["6. Objections sans confrontation", "« Pas intéressé / on a déjà » traités par questions, jamais frontalement."],
      ["7. Prochaine étape datée", "⭐ LA mesure de réussite : RDV ou rappel daté (« mardi 10 h ») = 2 · vague = 1 · rien = 0."],
    ],
  },
  {
    type: "entrant", titre: "📥 Demande entrante", sous: "Le client appelle (site, démo, recommandation) — il a déjà le besoin.",
    lignes: [
      ["1. Accueil & cadre", "On ne « présente » pas U'mob à froid : réponse rapide, on ne fait pas répéter, on remercie du contact."],
      ["2. Découverte flotte & coûts", "⭐ Reformuler le besoin AVANT de répondre : « vous livrez sur quel périmètre, combien par jour ? »"],
      ["3. Décisionnaire & timing", "Souvent acquis (c'est le décideur qui appelle) — noté 2 facilement, c'est normal."],
      ["4. Comparatif systématique", "Adapté à SA situation réelle : son thermique, son loueur actuel."],
      ["5. Prix — règle spéciale entrants", "Le client demande souvent le prix d'emblée. Fourchette APRÈS cadrage = 2 · fourchette immédiate sans découverte = 1 · prix précis + remise sans validation = 0."],
      ["6. Objections sans confrontation", "Reformulation sans confrontation."],
      ["7. Prochaine étape datée", "RDV terrain ou relevé de flotte daté."],
    ],
  },
  {
    type: "suivi", titre: "🔁 Suivi", sous: "Rappel convenu, vérification devis… souvent court.",
    lignes: [
      ["1. Accueil & cadre", "Rappel fait comme promis = bon accueil."],
      ["2. Découverte flotte & coûts", "N/A — un suivi de 1 min n'est pas noté sur la découverte."],
      ["3. Décisionnaire & timing", "N/A."],
      ["4. Comparatif systématique", "N/A."],
      ["5. Jamais le prix avant les 4 validations", "Noté seulement si le prix est abordé dans l'appel — N/A sinon."],
      ["6. Objections sans confrontation", "Traitement calme des blocages éventuels."],
      ["7. Prochaine étape datée", "⭐ Dater ferme le prochain pas."],
    ],
  },
  {
    type: "renouvellement", titre: "🔄 Renouvellement", sous: "Client équipé, fin de contrat.",
    lignes: [
      ["1. Accueil & cadre", "Ton de proximité adapté à un client existant."],
      ["2. Découverte flotte & coûts", "Orientée satisfaction : « ça tourne bien ? des pannes ? »"],
      ["3. Décisionnaire & timing", "Souvent déjà connu — facile 2."],
      ["4. Comparatif systématique", "N/A — pas besoin de convaincre un client équipé."],
      ["5. Jamais le prix avant les 4 validations", "Règle d'or. N/A si le prix n'est pas abordé."],
      ["6. Objections sans confrontation", "Sans confrontation."],
      ["7. Prochaine étape datée", "Devis de renouvellement daté."],
    ],
  },
  {
    type: "premier", titre: "📞 1er contact (hors prospection à froid)", sous: "Premier échange convenu ou chaleureux avec un prospect identifié.",
    lignes: [
      ["1. Accueil & cadre", "Cadre posé, motif annoncé."],
      ["2. Découverte flotte & coûts", "Flotte, usage, coûts actuels interrogés."],
      ["3. Décisionnaire & timing", "Qui décide, pour quand."],
      ["4. Comparatif systématique", "Thermique / concurrent / ancienne génération selon le cas."],
      ["5. Jamais le prix avant les 4 validations", "Règle d'or. N/A si le prix n'est pas abordé."],
      ["6. Objections sans confrontation", "Reformulation, anti-vente si besoin."],
      ["7. Prochaine étape datée", "⭐ Qualifier + booker le RDV terrain."],
    ],
  },
];

function Grille() {
  const [ouvert, setOuvert] = useState<TypeAppel | null>("entrant");
  return (
    <div className="space-y-4">
      <Card>
        <div className="text-sm font-bold text-slate-800 mb-1">📚 Grille de scoring — les critères selon le type d'appel</div>
        <div className="text-xs text-slate-600 leading-relaxed">
          Chaque appel est noté sur les critères <b>applicables à son type uniquement</b> (0 / 1 / 2, ou N/A). Les critères non applicables ne comptent JAMAIS dans la moyenne — au téléphone, un suivi de 1 min ne se juge pas comme une découverte de 20 min. Le manager peut ajuster toute note d'un clic : son jugement prime sur l'IA.
        </div>
      </Card>
      {GRILLE.map((g) => (
        <Card key={g.type}>
          <button onClick={() => setOuvert(ouvert === g.type ? null : g.type)} className="flex w-full items-center gap-2 text-left">
            <span className="text-sm font-bold text-slate-800">{g.titre}</span>
            <span className="ml-auto text-slate-400">{ouvert === g.type ? "▾" : "▸"}</span>
          </button>
          {ouvert === g.type && (
            <>
              <div className="mt-1 text-[11px] text-slate-500">{g.sous}</div>
              <div className="mt-2 space-y-1">
                {g.lignes.map(([c, dd], i) => (
                  <div key={i} className="flex items-start gap-2 rounded-lg bg-slate-50 px-3 py-1.5 text-[11px]">
                    <span className={"shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-bold " + (dd.startsWith("N/A") ? "bg-slate-200 text-slate-500" : "bg-cyan-50 text-cyan-700")}>{dd.startsWith("N/A") ? "N/A" : "noté"}</span>
                    <span className="text-slate-700"><b>{c}</b>{dd.startsWith("N/A") ? "" : <span className="text-slate-500"> — {dd}</span>}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </Card>
      ))}
      <Card>
        <div className="text-sm font-bold mb-1">⚖️ Règles transversales (tous types)</div>
        <div className="space-y-1 text-[11px] text-slate-600">
          <div className="rounded-lg bg-slate-50 px-3 py-1.5">Prix non abordé dans l'appel → critère 5 = N/A, jamais 0.</div>
          <div className="rounded-lg bg-slate-50 px-3 py-1.5">Score global = moyenne des seuls critères applicables.</div>
          <div className="rounded-lg bg-slate-50 px-3 py-1.5">Type d'appel détecté automatiquement (sens de l'appel + analyse IA), ajustable par le manager.</div>
          <div className="rounded-lg bg-slate-50 px-3 py-1.5">Chaque note est cliquable dans une conversation : 0 → 1 → 2 → N/A. Badge « ✎ ajusté » quand le manager contredit l'IA.</div>
        </div>
      </Card>
    </div>
  );
}


/* ————— Outils dates (dateISO = jj/mm/aaaa) ————— */
const cleDate = (d?: string): number => {
  if (!d) return 0;
  const p = d.trim().split(/[/\-]/).map(Number);
  if (p.length !== 3 || p.some(Number.isNaN)) return 0;
  return p[0] > 1000 ? p[0] * 10000 + p[1] * 100 + p[2] : p[2] * 10000 + p[1] * 100 + p[0];
};
const aujourdhui = () => { const p = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" }).split("-").map(Number); return p[0] * 10000 + p[1] * 100 + p[2]; }; // heure de Paris
const ilYA = (jours: number) => aujourdhui() - jours; // approximatif en jours calendaires compacts (ok pour des tris 7/30 j)
/* Date AFFICHÉE : toujours la vraie date de réalisation (dateISO jj/mm/aaaa),
   « auj. » uniquement si l'activité EST d'aujourd'hui. Le libellé historique
   `a.date` (« auj. » figé au moment de la création, ou l'heure pour les vieux
   appels webhook) ne doit jamais être affiché tel quel : il ment dès le
   lendemain. Repli sur a.date si dateISO est absent. */
const dateAffiche = (a: ActiviteC): string => {
  const iso = (a.dateISO || "").trim();
  if (cleDate(iso)) return iso && cleDate(iso) === aujourdhui() ? "auj." : iso;
  return (a.date || "").trim();
};
const dateLongue = () => new Date().toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/Paris" });

/* ————— Détection du mode de livraison ————— RÈGLE ANTI-INVENTION : la valeur
   vient UNIQUEMENT du champ modeLivraison de la fiche ; vide = « à qualifier »,
   jamais deviné depuis le secteur. */
const detecterMix = (modeLivraison: string): "thermique" | "elec" | "plateforme" | "aucun" | null => {
  const m = (modeLivraison || "").toLowerCase();
  if (!m) return null;
  if (/uber|deliveroo|justeat|just eat|plateforme|glovo/.test(m)) return "plateforme";
  if (/[ée]lectri/.test(m) || /\belec\b/.test(m)) return "elec";
  if (/thermi|essence|essence|carburant/.test(m)) return "thermique";
  if (/aucune|aucun|sans|rien/.test(m)) return "aucun";
  return null; // valeur non reconnue → à qualifier (jamais rangée de force)
};

/* ————— Construction des données console depuis l'état du CRM ————— */
const construire = (etat: EtatConsole) => {
  const entrepriseDe = (id: string) => etat.entreprises.find((e) => e.id === id);
  const contactDe = (id: string) => {
    const e = entrepriseDe(id);
    const ct = e && etat.contacts.find((c) => c.entrepriseIds.includes(e.id));
    return ct ? `${ct.prenom} ${ct.nom}`.trim() : "";
  };

  // Tous les appels consignés (manuels ou webhook RingOver), du plus récent au plus ancien.
  const appels = etat.entreprises.flatMap((e) =>
    (e.activites || []).filter((a) => a.type === "appel" || a.faitType === "appel").map((a) => ({ entreprise: e, a }))
  ).sort((x, y) => cleDate(y.a.dateISO) - cleDate(x.a.dateISO) || (y.a.heure || "").localeCompare(x.a.heure || ""));

  // Les appels « analysés » (webhook) vs consignés à la main.
  const analyses = appels.filter((x) => x.a.resumeIA || x.a.sentiment || x.a.scoreIA != null);
  const taches = etat.entreprises.flatMap((e) =>
    (e.activites || []).filter((a) => a.type === "tache" && a.echeance).map((a) => ({ entreprise: e, a }))
  );

  // Mix de livraison & zones, depuis les fiches entreprises réelles.
  const mix = { thermique: 0, elec: 0, plateforme: 0, aucun: 0, aQualifier: 0 };
  const zones = new Map<string, { nb: number; appels: number; mix: typeof mix }>();
  const secteurs = new Map<string, { nb: number; appels: number; mix: typeof mix }>();
  etat.entreprises.forEach((e) => {
    const d = detecterMix(e.modeLivraison);
    const cleMix = (m: typeof mix) => { if (d === "thermique") m.thermique++; else if (d === "elec") m.elec++; else if (d === "plateforme") m.plateforme++; else if (d === "aucun") m.aucun++; else m.aQualifier++; };
    cleMix(mix);
    const zone = (e.ville || "").trim() || "Ville à qualifier";
    if (!zones.has(zone)) zones.set(zone, { nb: 0, appels: 0, mix: { thermique: 0, elec: 0, plateforme: 0, aucun: 0, aQualifier: 0 } });
    const z = zones.get(zone)!; z.nb++; cleMix(z.mix);
    const sec = (e.secteur || "").trim() || "Secteur à qualifier";
    if (!secteurs.has(sec)) secteurs.set(sec, { nb: 0, appels: 0, mix: { thermique: 0, elec: 0, plateforme: 0, aucun: 0, aQualifier: 0 } });
    const s = secteurs.get(sec)!; s.nb++; cleMix(s.mix);
    const nbAppels = (e.activites || []).filter((a) => a.type === "appel" || a.faitType === "appel").length;
    z.appels += nbAppels; s.appels += nbAppels;
  });

  // Objections réellement entendues, détectées dans les transcriptions / sujets analysés.
  const OB = [["cher", "Prix / budget"], ["réfléchir|reflechir", "Besoin d'y réfléchir"], ["concurrent|autre loueur|ailleurs", "Concurrence"], ["autonomie|batterie", "Autonomie / batterie"], ["48 mois|engagement|durée|duree", "Engagement / durée"], ["associé|associe|associé", "Décideur non présent"]];
  const objections = new Map<string, number>();
  analyses.forEach(({ a }) => {
    const t = ((a.sujets || "") + " " + (a.transcription || "")).toLowerCase();
    OB.forEach(([re, label]) => { if (new RegExp(re).test(t)) objections.set(label, (objections.get(label) || 0) + 1); });
  });

  return { appels, analyses, taches, mix, zones: [...zones.entries()], secteurs: [...secteurs.entries()], objections: [...objections.entries()].sort((a, b) => b[1] - a[1]), entrepriseDe, contactDe };
};

/* ————— Barre empilée CSS (pas de lib de charts en prod) ————— */
const BarreMix = ({ m, total }: { m: any; total: number }) => {
  const parts = [["Thermique", m.thermique, "#0d9488"], ["Électrique", m.elec, "#3b82f6"], ["Plateforme", m.plateforme, "#e11d48"], ["Sans flotte", m.aucun, "#94a3b8"], ["À qualifier", m.aQualifier, "#e2e8f0"]];
  if (total === 0) return <div className="h-4 rounded-lg bg-slate-100" />;
  return (
    <div className="flex h-4 overflow-hidden rounded-lg">
      {parts.map(([l, n, c]: any) => n > 0 && (
        <div key={l} style={{ width: (n / total) * 100 + "%", background: c }} title={l + " : " + n} />
      ))}
    </div>
  );
};

/* ═══════════════════ BRIEF DU MANAGER (façon Modjo) ═══════════════════ */
function Brief({ d, etat, ajustements, onEcouter }: { d: ReturnType<typeof construire>; etat: EtatConsole; ajustements: Ajustements; onEcouter: () => void }) {
  const AUJ = aujourdhui();
  const cleD = (t?: string) => { const m = (t || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/); return m ? Number(m[3]) * 10000 + Number(m[2]) * 100 + Number(m[1]) : 0; };
  const devis = etat.entreprises.flatMap((e) => (e.devisHistorique || []).map((dv) => ({ e, dv })));
  const stD = (x: { dv: DevisC }) => x.dv.statut || "enregistre";
  const devisEnvoyes = devis.filter((x) => stD(x) === "envoye");
  const devisAcceptes = devis.filter((x) => stD(x) === "accepte");
  const devisRetard = devisEnvoyes.filter((x) => x.dv.dateRelanceFr && cleD(x.dv.dateRelanceFr) <= AUJ);
  const _7j = d.appels.filter((x) => cleDate(x.a.dateISO) >= ilYA(7));
  const duJour = d.taches.filter((x) => cleDate(x.a.echeance) <= aujourdhui());
  const membres = membresEquipe([...d.appels, ...d.taches]);

  // 🚨 À traiter par le manager : appels scorés faibles ou à sentiment négatif (données réelles uniquement).
  const aTraiter = d.appels.filter(({ a }) =>
    (a.scorecard && (scoreFlexible(a, ajustements) ?? 2) <= 1.2) || negatif(a)
  ).slice(0, 4);

  // 🎓 Actions de coaching DÉDUITES des vrais scores : critères les plus faibles / plus forts par personne.
  const actionsCoaching = membres.map((m) => {
    const as = d.appels.filter(({ a }) => commercialDe(a) === m.id);
    const parCritere = CRITERES.map(([k, l]) => {
      const notes = as.filter(({ a }) => estApplicable(a, k, ajustements)).map(({ a }) => noteEffective(a, k, ajustements));
      return { l, moy: notes.length ? notes.reduce((x, y) => x + y, 0) / notes.length : null };
    }).filter((x) => x.moy !== null).sort((x, y) => (x.moy! - y.moy!));
    return { m, faibles: parCritere.slice(0, 2), force: parCritere.length ? parCritere[parCritere.length - 1] : null, nbAppels: as.length };
  });

  return (
    <div className="space-y-4">
      <div className="rounded-2xl bg-gradient-to-r from-teal-600 to-cyan-700 p-5 text-white">
        <div className="text-[11px] font-bold uppercase tracking-widest opacity-80">Brief du manager · {dateLongue()}</div>
        <div className="mt-1 text-lg font-black">Bonjour Corentin 👋 — {_7j.length} appel{_7j.length > 1 ? "s" : ""} sur les 7 derniers jours · {membres.length} membre{membres.length > 1 ? "s" : ""} suivi{membres.length > 1 ? "s" : ""} (dont toi)</div>
        <div className="mt-1 text-[12px] opacity-90">2 minutes : qui a besoin de toi aujourd'hui, quoi écouter, quoi coacher.</div>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {membres.map((m) => {
          const as = d.appels.filter(({ a }) => commercialDe(a) === m.id);
          const scores = as.map(({ a }) => scoreFlexible(a, ajustements)).filter((x): x is number => x !== null);
          const moy = scores.length ? Math.round((scores.reduce((x, y) => x + y, 0) / scores.length) * 10) / 10 : null;
          const nb7j = as.filter(({ a }) => cleDate(a.dateISO) >= ilYA(7)).length;
          return (
            <Card key={m.id} className={m.moi ? "border-cyan-300" : ""}>
              <div className="flex items-center gap-2.5">
                <span className={"flex h-9 w-9 items-center justify-center rounded-full text-[12px] font-black text-white " + (m.moi ? "bg-gradient-to-br from-teal-500 to-cyan-600" : "bg-slate-300")}>{m.initiales}</span>
                <div className="min-w-0">
                  <div className="text-[13px] font-black text-slate-800">{m.nom}{m.moi && <span className="ml-1.5 rounded-full bg-cyan-50 px-1.5 py-0.5 text-[8.5px] font-bold text-cyan-700">MOI</span>}</div>
                  <div className="text-[10px] text-slate-400">{m.role}</div>
                </div>
                <span className="ml-auto">{moy !== null ? <Etoiles score={Math.round((moy / 2) * 5)} /> : null}</span>
              </div>
              <div className="mt-2 grid grid-cols-3 gap-1.5 text-center text-[10px]">
                <div className="rounded-lg bg-slate-50 py-1.5"><b className="block text-[15px] text-slate-800">{nb7j}</b><span className="text-slate-400">appels 7 j</span></div>
                <div className="rounded-lg bg-slate-50 py-1.5"><b className="block text-[15px] text-slate-800">{moy ?? "—"}/2</b><span className="text-slate-400">score</span></div>
                <div className="rounded-lg bg-slate-50 py-1.5"><b className="block text-[15px] text-slate-800">{as.length}</b><span className="text-slate-400">total</span></div>
              </div>
            </Card>
          );
        })}
      </div>

      <Card>
        <div className="text-sm font-bold mb-2">🚨 À traiter par le manager aujourd'hui</div>
        {aTraiter.length === 0 ? <div className="text-xs text-slate-400">Rien d'urgent signalé — pas d'appel faible ni de sentiment négatif détecté 🎉</div> : (
          <div className="space-y-1.5">
            {aTraiter.map(({ entreprise, a }) => (
              <button key={cleAppel(a)} onClick={onEcouter} className="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left hover:bg-slate-50">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-rose-50 text-rose-600">▶</span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[12.5px] font-bold text-slate-800">{entreprise.nomCommercial || entreprise.nom} · {prenomDe(commercialDe(a), membres)}</span>
                  <span className="block truncate text-[11px] text-slate-500">{((a.resumeIA || couperRetour(a.texte).principal) || "").slice(0, 90)}</span>
                </span>
                <span className="text-right shrink-0">
                  <EtoilesFlex a={a} adj={ajustements} />
                  <span className="block text-[9px] font-bold text-slate-400">{negatif(a) ? "sentiment négatif" : TYPE_LABEL[typeAuto(a)]}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </Card>

      <Card>
        <div className="text-sm font-bold mb-2">🎓 Actions de coaching repérées (déduites des scores réels)</div>
        {d.appels.length === 0 ? <div className="text-xs text-slate-400">Les actions apparaîtront dès les premiers appels scorés par l'IA.</div> : (
          <div className="space-y-1.5 text-[12px] text-slate-600">
            {actionsCoaching.map(({ m, faibles, force, nbAppels }) => (
              nbAppels === 0 ? null : (
                <div key={m.id} className="space-y-1">
                  {faibles.map((f) => (
                    <div key={f.l} className="rounded-lg bg-amber-50 px-3 py-2"><b>{m.moi ? "Toi (manager)" : m.nom} — {f.l} :</b> moyenne {Math.round(f.moy! * 10) / 10}/2 — à retravailler (réécoute + grille de scoring).</div>
                  ))}
                  {force && <div className="rounded-lg bg-emerald-50 px-3 py-2"><b>{m.moi ? "Toi (manager)" : m.nom} — force à répliquer :</b> {force.l} ({Math.round(force.moy! * 10) / 10}/2) — extraits à mettre en playlist pour l'équipe.</div>}
                </div>
              )
            ))}
          </div>
        )}
      </Card>

      {devisRetard.length > 0 && (
        <Card className="border-rose-200 bg-rose-50">
          <div className="font-semibold text-rose-700 mb-2 text-sm">🧾 Devis à relancer ({devisRetard.length})</div>
          {devisRetard.map(({ e, dv }) => (
            <div key={dv.id} className="rounded-lg bg-white/70 px-3 py-2 mb-1 text-xs">
              <b>{e.nomCommercial || e.nom}</b> — devis n° {dv.resume?.numOffre || "—"} · relance due le {dv.dateRelanceFr} · <span className="font-bold text-rose-700">{(dv.resume?.loyerMensuelHT || 0).toLocaleString("fr-FR")} € HT/mois en jeu</span>
            </div>
          ))}
        </Card>
      )}

      {duJour.length > 0 && (
        <Card>
          <div className="font-semibold text-slate-800 mb-2 text-sm">✅ À faire aujourd'hui</div>
          {duJour.map(({ entreprise, a }, i) => (
            <div key={i} className="text-xs text-slate-600 py-1 border-t border-slate-100 first:border-0">
              <b>{entreprise.nomCommercial || entreprise.nom}</b> — {couperRetour(a.texte).principal} <span className="text-slate-400">(échéance {a.echeance})</span>
              {couperRetour(a.texte).retour && <div className="italic text-slate-500">💬 Retour consigné : « {couperRetour(a.texte).retour} »</div>}
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}

/* ═══════════════════ ÉQUIPE (vue manager, façon Modjo) ═══════════════════ */
function Equipe({ d, etat, ajustements, onVoir, onOuvreFiche }: { d: ReturnType<typeof construire>; etat: EtatConsole; ajustements: Ajustements; onVoir: (commercialId: string) => void; onOuvreFiche: (f: { type: string; id: string }) => void }) {
  /* Détail cliquable par membre : deals / suivis / tâches / contacts. */
  const [detail, setDetail] = useState<{ m: string; s: string } | null>(null);
  const membres = membresEquipe([...d.appels, ...d.taches]);
  return (
    <div className="space-y-4">
      <div className="rounded-2xl bg-gradient-to-r from-teal-600 to-cyan-700 p-4 text-white">
        <div className="text-base font-black">👥 Vue équipe — un coup d'œil par commercial</div>
        <div className="mt-1 text-[12px] opacity-90">Une carte par compte de l'équipe : les appels et tâches créés depuis le CRM sont attribués automatiquement à leur auteur ; les appels arrivés via la ligne Ringover partagée restent sur la carte du manager.</div>
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {membres.map((m) => {
          const as = d.appels.filter(({ a }) => commercialDe(a) === m.id);
          const scores = as.map(({ a }) => scoreFlexible(a, ajustements)).filter((x): x is number => x !== null);
          const moy = scores.length ? Math.round((scores.reduce((x, y) => x + y, 0) / scores.length) * 10) / 10 : null;
          const nb7j = as.filter(({ a }) => cleDate(a.dateISO) >= ilYA(7)).length;
          const parType = (["prospection", "entrant", "premier", "suivi", "renouvellement"] as TypeAppel[]).map((t) => ({ t, n: as.filter(({ a }) => typeAuto(a) === t).length })).filter((x) => x.n > 0);
          const mesDeals = etat.deals.filter((x) => commercialDeal(x) === m.id);
          const mesTaches = d.taches.filter(({ a }) => commercialDe(a) === m.id);
          const mesSuivis = as.filter(({ a }) => typeAuto(a) === "suivi");
          const mesEntreprises = new Set(as.map(({ entreprise }) => entreprise.id));
          const mesContacts = etat.contacts.filter((c) => c.entrepriseIds.some((eid) => mesEntreprises.has(eid)));
          return (
            <Card key={m.id} className={m.moi ? "border-cyan-300" : ""}>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <span className={"flex h-10 w-10 items-center justify-center rounded-full font-black text-white " + (m.moi ? "bg-gradient-to-br from-teal-500 to-cyan-600" : "bg-slate-300")}>{m.initiales}</span>
                  <div>
                    <div className="text-sm font-black text-slate-800">{m.nom}{m.moi && <span className="ml-1.5 rounded-full bg-cyan-50 px-1.5 py-0.5 text-[8.5px] font-bold text-cyan-700">MOI · manager</span>}</div>
                    <div className="text-[11px] text-slate-400">{m.role}</div>
                  </div>
                </div>
                {moy !== null && <Etoiles score={Math.round((moy / 2) * 5)} />}
              </div>
              <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                <div className="rounded-xl bg-slate-50 py-2"><div className="text-lg font-black text-slate-800">{nb7j}</div><div className="text-[9.5px] font-bold uppercase text-slate-400">appels 7 j</div></div>
                <div className="rounded-xl bg-slate-50 py-2"><div className="text-lg font-black text-slate-800">{moy ?? "—"}/2</div><div className="text-[9.5px] font-bold uppercase text-slate-400">score applicable</div></div>
                <div className="rounded-xl bg-slate-50 py-2"><div className="text-lg font-black text-slate-800">{as.length}</div><div className="text-[9.5px] font-bold uppercase text-slate-400">appels total</div></div>
              </div>
              <div className="mt-2.5 flex flex-wrap gap-1">
                {parType.map((x) => (
                  x.t === "suivi" ? (
                    <button key={x.t} onClick={() => setDetail(detail && detail.m === m.id && detail.s === "suivis" ? null : { m: m.id, s: "suivis" })}
                      title="Voir ses appels de suivi"
                      className={"rounded-full px-2 py-0.5 text-[9.5px] font-bold transition-colors " + (detail && detail.m === m.id && detail.s === "suivis" ? "bg-cyan-700 text-white" : "border border-slate-200 text-slate-500 hover:border-cyan-400 hover:text-cyan-700")}>{TYPE_LABEL[x.t]} · {x.n} ▾</button>
                  ) : (
                    <span key={x.t} className="rounded-full border border-slate-200 px-2 py-0.5 text-[9.5px] font-bold text-slate-500">{TYPE_LABEL[x.t]} · {x.n}</span>
                  )
                ))}
                {parType.length === 0 && <span className="text-[10px] text-slate-400">se remplira automatiquement avec les appels</span>}
              </div>
              <div className="mt-2.5 flex flex-wrap gap-1">
                {([["deals", "🎯", mesDeals.length], ["taches", "✅", mesTaches.length], ["contacts", "📇", mesContacts.length]] as [string, string, number][]).map(([sec, ico, n]) => (
                  <button key={sec} onClick={() => setDetail(detail && detail.m === m.id && detail.s === sec ? null : { m: m.id, s: sec })}
                    className={"rounded-full px-2 py-0.5 text-[9.5px] font-bold transition-colors " + (detail && detail.m === m.id && detail.s === sec ? "bg-cyan-700 text-white" : "border border-slate-200 text-slate-500 hover:border-cyan-400 hover:text-cyan-700")}>{ico} {n} {sec === "deals" ? "deal" + (n > 1 ? "s" : "") : sec === "taches" ? "tâche" + (n > 1 ? "s" : "") : "contact" + (n > 1 ? "s" : "")}</button>
                ))}
              </div>
              {detail && detail.m === m.id && (
                <div className="mt-2 max-h-56 space-y-1 overflow-y-auto rounded-xl bg-slate-50 p-2">
                  {detail.s === "deals" && (mesDeals.length ? mesDeals.map((de) => {
                    const e = d.entrepriseDe(de.entrepriseId);
                    return (
                      <a key={de.id} href={hrefDeal(de.id)} onClick={clicDeal(() => onOuvreFiche({ type: "deal", id: de.id }))}
                        className="block rounded-lg bg-white px-2 py-1.5 text-[10.5px] font-bold text-slate-700 shadow-sm hover:text-cyan-700" style={{ textDecoration: "none" }}>
                        🎯 {(de.titre || (de as any).nom || "Deal")} <span className="font-normal text-slate-400">{e ? e.nomCommercial || e.nom : "—"} · {de.etape}{de.montant ? " · " + de.montant.toLocaleString("fr-FR") + " €" : ""} ↗</span>
                      </a>
                    );
                  }) : <div className="text-[10px] text-slate-400">Aucun deal pour l'instant — les deals créés depuis son compte apparaîtront ici.</div>)}
                  {detail.s === "suivis" && (mesSuivis.length ? mesSuivis.map(({ entreprise, a }) => (
                    <div key={cleAppel(a)} className="rounded-lg bg-white px-2 py-1.5 text-[10.5px] shadow-sm">
                      <span className="font-bold text-slate-700">🔁 {entreprise.nomCommercial || entreprise.nom}</span> <span className="font-normal text-slate-400">{dateAffiche(a)} · {(a.resumeIA || a.texte || "").slice(0, 80)}</span>
                    </div>
                  )) : <div className="text-[10px] text-slate-400">Aucun appel de suivi pour l'instant.</div>)}
                  {detail.s === "taches" && (mesTaches.length ? mesTaches.map(({ entreprise, a }) => (
                    <div key={entreprise.id + (a.texte || "") + (a.echeance || "")} className="rounded-lg bg-white px-2 py-1.5 text-[10.5px] shadow-sm">
                      <span className="font-bold text-slate-700">✅ {couperRetour(a.texte || "Tâche").principal.slice(0, 70)}</span> <span className="font-normal text-slate-400">{entreprise.nomCommercial || entreprise.nom} · échéance {a.echeance || "—"}</span>
                      {couperRetour(a.texte).retour && <div className="italic text-slate-500">💬 « {couperRetour(a.texte).retour} »</div>}
                    </div>
                  )) : <div className="text-[10px] text-slate-400">Aucune tâche pour l'instant.</div>)}
                  {detail.s === "contacts" && (mesContacts.length ? mesContacts.slice(0, 50).map((c) => {
                    const e = etat.entreprises.find((x) => c.entrepriseIds.includes(x.id));
                    return (
                      <a key={c.id} href={"#/contact/" + encodeURIComponent(c.id)} onClick={clicDeal(() => onOuvreFiche({ type: "contact", id: c.id }))}
                        className="block rounded-lg bg-white px-2 py-1.5 text-[10.5px] font-bold text-slate-700 shadow-sm hover:text-cyan-700" style={{ textDecoration: "none" }}>
                        📇 {(c.prenom + " " + c.nom).trim()} <span className="font-normal text-slate-400">{e ? e.nomCommercial || e.nom : ""} ↗</span>
                      </a>
                    );
                  }) : <div className="text-[10px] text-slate-400">Aucun contact rattaché à ses comptes pour l'instant.</div>)}
                </div>
              )}
              <button onClick={() => onVoir(m.id)} className="mt-3 w-full rounded-xl bg-slate-50 py-1.5 text-[11px] font-bold text-cyan-700 hover:bg-cyan-50">Voir ses conversations →</button>
            </Card>
          );
        })}
        <Card className="border-dashed">
          <div className="flex items-center gap-2.5">
            <span className="flex h-10 w-10 items-center justify-center rounded-full border-2 border-dashed border-slate-300 font-black text-slate-300">＋</span>
            <div>
              <div className="text-sm font-black text-slate-500">Futurs commerciaux</div>
              <div className="text-[11px] text-slate-400">Leur carte se créera automatiquement dès le 1er appel passé sur leur ligne RingOver — rien à configurer, aucune donnée fictive.</div>
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
}

/* ═══════════════════ CONVERSATIONS (filtre commercial + playlists) ═══════════════════ */
function Conversations({ d, ajustements, onAjuste, filtre, onFiltre, playlists, onAjouterPlaylist }: {
  d: ReturnType<typeof construire>; ajustements: Ajustements;
  onAjuste: (a: ActiviteC, cle: string, note: NoteFlexible) => void;
  filtre: string; onFiltre: (id: string) => void;
  playlists: Playlist[]; onAjouterPlaylist: (playlistId: string, cle: string, titre: string) => void;
}) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState<string | null>(null);
  const membres = membresEquipe([...d.appels, ...d.taches]);
  const filtres = d.appels.filter(({ entreprise, a }) => {
    if (filtre !== "tous" && commercialDe(a) !== filtre) return false;
    const s = (q || "").toLowerCase();
    return !s || (entreprise.nom + " " + (a.resumeIA || "") + " " + (a.sujets || "") + " " + (a.transcription || "") + " " + a.texte).toLowerCase().includes(s);
  });
  const actif = filtres.find((x) => x.a.appelId === sel || (!x.a.appelId && x.a.texte === sel)) || null;
  const cycleNote = (n: NoteFlexible): NoteFlexible => (n === 0 ? 1 : n === 1 ? 2 : n === 2 ? -1 : 0);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="🔍 Rechercher dans les conversations…"
          className="w-64 rounded-xl border border-slate-200 px-3 py-1.5 text-[12px] outline-none focus:border-cyan-500" />
        <div className="flex gap-1.5 text-[11px] font-bold">
          {[["tous", "Tous"], ...membres.map((m) => [m.id, m.moi ? "Moi" : m.nom.split(" ")[0]])].map(([id, l]: any) => (
            <button key={id} onClick={() => onFiltre(id)}
              className={"rounded-full px-2.5 py-0.5 " + (filtre === id ? "bg-cyan-700 text-white" : "border border-slate-200 text-slate-500 hover:border-cyan-400")}>{l}</button>
          ))}
        </div>
      </div>
      <div className="grid gap-4 lg:grid-cols-[340px_1fr]">
        <Card className="p-0 overflow-hidden">
          <div className="max-h-[600px] overflow-y-auto">
            {filtres.length === 0 && <div className="p-4 text-xs text-slate-400">Aucun appel{q ? " pour cette recherche" : " consigné pour l'instant"}.</div>}
            {filtres.map(({ entreprise, a }, i) => (
              <button key={i} onClick={() => setSel(a.appelId || a.texte)}
                className={"w-full text-left px-3 py-2.5 border-t border-slate-100 hover:bg-slate-50 " + ((a.appelId || a.texte) === sel ? "bg-cyan-50" : "")}>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-slate-800 truncate">{entreprise.nomCommercial || entreprise.nom}</span>
                  {<EtoilesFlex a={a} adj={ajustements} />}
                </div>
                <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                  <BadgeType a={a} />
                  <span className="text-[9.5px] font-bold text-slate-400">👤 {prenomDe(commercialDe(a), membres)}</span>
                </div>
                <div className="text-[10px] text-slate-400">{dateAffiche(a)} {a.heure || ""} · {a.directionAppel || "appel"} {a.dureeAppel ? "· " + a.dureeAppel : ""}</div>
                <div className="text-[11px] text-slate-500 line-clamp-2">{a.resumeIA || couperRetour(a.texte).principal}</div>
              </button>
            ))}
          </div>
        </Card>
        {actif ? (
          <Card>
            <div className="flex items-start justify-between gap-2 flex-wrap">
              <div>
                <div className="text-sm font-bold text-slate-800">{actif.entreprise.nomCommercial || actif.entreprise.nom}</div>
                <div className="text-[11px] text-slate-400">{dateAffiche(actif.a)} {actif.a.heure || ""} · {d.contactDe(actif.entreprise.id) || "contact à qualifier"} · {(actif.entreprise.ville || "ville à qualifier")} · 👤 {prenomDe(commercialDe(actif.a), membres)}</div>
              </div>
              <div className="flex items-center gap-2">
                {badgeSentiment(actif.a.sentiment)}
                {<EtoilesFlex a={actif.a} adj={ajustements} />}
                {actif.a.scorecard && <BadgeType a={actif.a} />}
                {actif.a.urlEnregistrement && <a href={actif.a.urlEnregistrement} target="_blank" rel="noreferrer" className="rounded-full bg-cyan-600 px-3 py-1 text-[11px] font-bold text-white">▶️ Enregistrement</a>}
              </div>
            </div>
            {(actif.a.resumeIA || actif.a.sujets) && (
              <div className="mt-3 rounded-xl bg-cyan-50/70 p-3">
                {actif.a.resumeIA && <><div className="text-[10px] font-bold uppercase tracking-wider text-cyan-800">✨ Résumé IA</div><p className="text-xs text-slate-700 mt-0.5">{actif.a.resumeIA}</p></>}
                {actif.a.sujets && <div className="text-[11px] text-cyan-800 mt-1.5">🧩 Sujets / signaux détectés : {actif.a.sujets}</div>}
                {actif.a.scorecard && (
                  <div className="mt-2 rounded-lg bg-white/80 p-2.5">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-cyan-800 mb-1.5">📋 Scorecard Plan de vente U'mob — version téléphone (notes cliquables, N/A exclus)</div>
                    <div className="mb-2 flex items-start gap-2 rounded-lg bg-cyan-50 px-2.5 py-1.5 text-[10.5px]">
                      <span>🔎 <b>Type d'appel analysé :</b> {TYPE_LABEL[typeAuto(actif.a)]}</span>
                      <span className="ml-auto font-bold text-slate-500">{CRITERES.filter(([k]) => estApplicable(actif.a, k, ajustements)).length} critères notés · les autres N/A (exclus)</span>
                    </div>
                    <div className="space-y-1">
                      {CRITERES.filter(([k]) => estApplicable(actif.a, k, ajustements)).map(([k, l]) => {
                        const eff = noteEffective(actif.a, k, ajustements);
                        const ia = actif.a.scorecard?.[k]?.note;
                        const cAdj = ajustements[cleAppel(actif.a)]?.[k];
                        const ajuste = cAdj !== undefined && cAdj !== ia;
                        const jj = actif.a.scorecard?.[k]?.j;
                        return (
                          <div key={k} className="flex items-start gap-2 text-[10.5px]">
                            <button title="Cliquer pour ajuster : 0 → 1 → 2 → N/A (ton jugement prime sur l'IA)" onClick={() => onAjuste(actif.a, k, cycleNote(eff))} className="shrink-0 transition-transform hover:scale-110">
                              <span className={"rounded px-1.5 py-0.5 font-bold " + (eff === -1 ? "bg-slate-100 text-slate-400" : eff === 2 ? "bg-emerald-100 text-emerald-700" : eff === 1 ? "bg-amber-100 text-amber-700" : "bg-rose-100 text-rose-700")}>{eff === -1 ? "N/A" : eff + "/2"}</span>
                            </button>
                            <span className="text-slate-600"><b>{l}</b>{ajuste && <span className="ml-1 text-[9px] font-bold text-amber-600">✎ ajusté</span>}{jj ? <span className="text-slate-400"> — {jj}</span> : null}</span>
                          </div>
                        );
                      })}
                      {CRITERES.filter(([k]) => estApplicable(actif.a, k, ajustements)).length === 0 && (
                        <div className="text-[10.5px] text-slate-400">Aucun critère applicable à ce type d'appel — rien d'autre à noter.</div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
            {actif.a.transcription ? (
              <details className="mt-3" open>
                <summary className="cursor-pointer text-[11px] font-semibold uppercase tracking-wider text-slate-400">✍️ Transcription</summary>
                <div className="mt-2 max-h-72 overflow-y-auto rounded-xl border border-slate-100 p-3 text-xs leading-relaxed text-slate-600 whitespace-pre-wrap">{actif.a.transcription}</div>
              </details>
            ) : (
              <div className="mt-3 text-[11px] text-slate-400 italic">Pas de transcription (appel consigné manuellement, ou plan RingOver sans transcription).</div>
            )}
            <div className="mt-3 flex items-center gap-2 flex-wrap text-[10.5px]">
              <span className="font-bold text-slate-400">✂️ Ajouter à une playlist :</span>
              {playlists.length === 0 && <span className="text-slate-400">crée ta 1re playlist dans l'onglet ✂️ Playlists, puis reviens ajouter cet appel.</span>}
              {playlists.map((p) => {
                const cle = cleAppel(actif.a);
                const dedans = p.items.some((it) => it.cle === cle);
                return (
                  <button key={p.id} onClick={() => !dedans && onAjouterPlaylist(p.id, cle, (actif.entreprise.nomCommercial || actif.entreprise.nom) + " · " + actif.a.date)}
                    className={"rounded-full px-2 py-0.5 font-bold " + (dedans ? "border border-emerald-200 bg-emerald-50 text-emerald-700" : "border border-slate-200 text-slate-500 hover:border-cyan-400 hover:text-cyan-700")}>
                    {dedans ? "✓ " : ""}{p.nom.length > 28 ? p.nom.slice(0, 28) + "…" : p.nom}
                  </button>
                );
              })}
            </div>
            <div className="mt-2 text-[10px] text-slate-400">Note CRM : {actif.a.texte}</div>
          </Card>
        ) : (
          <Card><div className="text-xs text-slate-400">Sélectionne une conversation à gauche. Recherche plein texte sur les transcriptions et résumés IA incluses.</div></Card>
        )}
      </div>
    </div>
  );
}

/* ═══════════════════ PLAYLISTS (best practices de l'équipe) ═══════════════════ */
function Playlists({ d, playlists, ajustements, onCreer, onSupprimer, onRetirer, onOuvrir }: {
  d: ReturnType<typeof construire>; playlists: Playlist[]; ajustements: Ajustements;
  onCreer: (nom: string) => void; onSupprimer: (id: string) => void; onRetirer: (id: string, cle: string) => void; onOuvrir: () => void;
}) {
  const [nom, setNom] = useState("");
  return (
    <div className="space-y-4">
      <div className="rounded-2xl bg-gradient-to-r from-teal-600 to-cyan-700 p-4 text-white">
        <div className="text-base font-black">✂️ Playlists — les meilleurs moments de l'équipe</div>
        <div className="mt-1 text-[12px] opacity-90">Tes extraits d'appels réels à rejouer en coaching (onboarding, objections, forces à répliquer). Ajoute des appels depuis une conversation → « ✂️ Ajouter à une playlist ».</div>
      </div>
      <Card>
        <div className="flex gap-2">
          <input value={nom} onChange={(e) => setNom(e.target.value)} placeholder="Nom de la nouvelle playlist (ex : Objection « c'est trop cher »)"
            className="flex-1 rounded-xl border border-slate-200 px-3 py-1.5 text-[12px] outline-none focus:border-cyan-500" />
          <button onClick={() => { if (nom.trim()) { onCreer(nom); setNom(""); } }}
            className="rounded-xl bg-cyan-700 px-3 py-1.5 text-[12px] font-bold text-white hover:bg-cyan-800">➕ Créer</button>
        </div>
      </Card>
      {playlists.length === 0 && <Card><div className="text-xs text-slate-400">Aucune playlist pour l'instant — crée la première ci-dessus, puis ajoute des extraits depuis l'onglet Conversations.</div></Card>}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {playlists.map((p) => (
          <Card key={p.id}>
            <div className="flex items-start justify-between gap-2">
              <div className="text-sm font-black text-slate-800">{p.nom}</div>
              <button onClick={() => onSupprimer(p.id)} title="Supprimer la playlist" className="text-[11px] font-bold text-slate-300 hover:text-rose-600">🗑</button>
            </div>
            <div className="mt-2 space-y-1.5">
              {p.items.length === 0 ? <div className="text-[11px] text-slate-400">Vide — ajoute des extraits depuis une conversation (✂️).</div> : p.items.map((it) => {
                const x = d.appels.find((y) => cleAppel(y.a) === it.cle);
                return (
                  <div key={it.cle} className="flex items-center gap-2 rounded-xl bg-slate-50 px-2.5 py-2">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-cyan-700 text-[10px] text-white">▶</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12px] font-bold text-slate-700">{it.titre}</span>
                      <span className="block text-[10px] text-slate-400">{x ? (x.a.resumeIA || x.a.texte || "").slice(0, 60) + "…" : "appel introuvable dans le CRM"}</span>
                    </span>
                    {x && <span className="shrink-0"><EtoilesFlex a={x.a} adj={ajustements} /></span>}
                    {x?.a.urlEnregistrement && <a href={x.a.urlEnregistrement} target="_blank" rel="noreferrer" className="shrink-0 text-[10px] font-bold text-cyan-600 hover:underline">▶️</a>}
                    <button onClick={() => onRetirer(p.id, it.cle)} title="Retirer de la playlist" className="shrink-0 text-[11px] font-bold text-slate-300 hover:text-rose-600">✕</button>
                  </div>
                );
              })}
            </div>
            <button onClick={onOuvrir} className="mt-2 rounded-full border border-dashed border-slate-300 px-3 py-1 text-[11px] font-bold text-slate-400 hover:border-cyan-400 hover:text-cyan-700">+ Ajouter un appel (onglet Conversations)</button>
          </Card>
        ))}
      </div>
    </div>
  );
}

/* ═══════════════════ DEALS ═══════════════════ */
function Deals({ d, etat, onOuvreFiche }: { d: ReturnType<typeof construire>; etat: EtatConsole; onOuvreFiche: (f: { type: string; id: string }) => void }) {
  /* Trois familles : en cours, gagnés, perdus. Par défaut on montre les
     deals EN COURS (pipeline actif) ; les boutons ci-dessous révèlent les
     gagnés / perdus, avec leur vrai montant. */
  const [ongletDeals, setOngletDeals] = useState<"actifs" | "gagnes" | "perdus">("actifs");
  const gagnes = etat.deals.filter((x) => x.etape === "Gagné");
  const perdus = etat.deals.filter((x) => x.etape === "Perdu");
  const actifs = etat.deals.filter((x) => x.etape !== "Gagné" && x.etape !== "Perdu");
  const visibles = ongletDeals === "actifs" ? actifs : ongletDeals === "gagnes" ? gagnes : perdus;
  const eur = (xs: DealC[]) => xs.reduce((t, x) => t + (x.montant || 0), 0).toLocaleString("fr-FR");
  const sante = (de: DealC) => {
    const e = d.entrepriseDe(de.entrepriseId);
    const appelsE = (e?.activites || []).filter((a) => a.type === "appel" || a.faitType === "appel");
    const dernier = appelsE.length ? cleDate(appelsE.map((a) => a.dateISO).sort().reverse()[0]) : 0;
    const neg = appelsE.some((a) => negatif(a));
    if (neg) return ["risque", "Sentiment négatif sur un appel récent", "text-rose-600"];
    if (dernier && aujourdhui() - dernier > 1400) return ["attention", "Aucun appel depuis plus de 2 semaines", "text-amber-600"];
    if (!dernier) return ["attention", "Aucun appel consigné sur ce compte", "text-amber-600"];
    return ["ok", "Activité récente", "text-emerald-600"];
  };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1.5">
        {([["actifs", "🔄 En cours", actifs.length, "bg-cyan-700 text-white", "border border-slate-200 text-slate-500 hover:border-cyan-400"],
           ["gagnes", "🏆 Gagnés", gagnes.length, "bg-emerald-600 text-white", "border border-slate-200 text-slate-500 hover:border-emerald-400"],
           ["perdus", "❌ Perdus", perdus.length, "bg-rose-600 text-white", "border border-slate-200 text-slate-500 hover:border-rose-400"]] as const).map(([id, l, n, actif, inactif]) => (
          <button key={id} onClick={() => setOngletDeals(id)}
            className={"rounded-full px-3 py-1 text-[11px] font-bold " + (ongletDeals === id ? actif : inactif)}>{l} · {n}</button>
        ))}
        <span className="ml-auto self-center text-[11px] font-bold text-slate-400">
          {ongletDeals === "actifs" ? "Pipeline actif : " + eur(actifs) + " €" : ongletDeals === "gagnes" ? "Total gagné : " + eur(gagnes) + " €" : "Total perdu : " + eur(perdus) + " €"}
        </span>
      </div>
      {visibles.length === 0 && <Card><div className="text-xs text-slate-400">{ongletDeals === "actifs" ? "Aucun deal actif. Les deals créés dans le CRM apparaissent ici avec leur santé calculée depuis les appels (règle : jamais d'invention, un deal sans appel est « à surveiller », pas « à risque »)." : ongletDeals === "gagnes" ? "Aucun deal gagné pour l'instant." : "Aucun deal perdu — parfait."}</div></Card>}
      {visibles.map((de) => {
        const e = d.entrepriseDe(de.entrepriseId);
        const [s, pourquoi, c] = sante(de) as any;
        const icone = s === "ok" ? "🟢" : s === "attention" ? "🟡" : "🔴";
        return (
          <a key={de.id} href={hrefDeal(de.id)} onClick={clicDeal(() => onOuvreFiche({ type: "deal", id: de.id }))}
            className="block rounded-2xl border border-slate-200 bg-white p-4 shadow-sm transition hover:-translate-y-px hover:border-cyan-300 hover:shadow-md" style={{ textDecoration: "none" }}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="min-w-0">
                <div className="text-sm font-bold text-slate-800 truncate">{icone} {de.titre} <span className="text-[10px] font-bold text-cyan-600">↗</span></div>
                <div className="text-[11px] text-slate-400">{e ? e.nomCommercial || e.nom : "—"} · {de.etape} · {de.montant ? de.montant.toLocaleString("fr-FR") + " €" : "montant non chiffré"}</div>
              </div>
              <div className={"text-[11px] font-semibold " + c}>{pourquoi}</div>
            </div>
          </a>
        );
      })}
    </div>
  );
}

