import { createClient } from "@supabase/supabase-js";

// ── Client Supabase (base de données + connexion) ──────────────────────────
// Les 2 valeurs viennent du fichier .env (voir .env.example + README).
// Ce sont des valeurs PUBLIQUES par design : la sécurité des données repose
// sur les Row Level Security de Supabase (voir supabase/schema.sql), jamais
// sur le secret de ces clés.
const url = (import.meta.env.VITE_SUPABASE_URL as string | undefined) || "";
const cle = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined) || "";

// Vrai uniquement si le .env est bien rempli. Sinon, l'application affiche
// un écran « configuration manquante » au lieu de planter en silence.
export const configOk = url.startsWith("http") && cle.length > 20;

export const supabase = createClient(url || "http://localhost", cle || "cle-manquante", {
  auth: { persistSession: true, autoRefreshToken: true },
});

// ── Couche de données du CRM ───────────────────────────────────────────────
// L'état complet du CRM (entreprises, contacts, deals + activités) vit dans la
// table `crm_etat`, mais SHARDÉ : la ligne `main` contient tout SAUF le tableau
// `entreprises`, réparti dans des lignes `ent-0000`, `ent-0001`, ... d'environ
// 1 Mo de JSON chacune. Raison : écrire la ligne complète (~10 Mo de jsonb)
// dépasse le statement_timeout de Postgres (erreur 57014) ; ~1 Mo passe en
// quelques centaines de ms. La lecture fusionne main + shards (dédup par id).

export interface LigneEtat {
  id: string;
  data: unknown;
  maj?: string;
}

// ⚠️ 08/12 : à 1 Mo, l'upsert jsonb commence à dépasser le statement_timeout
// Supabase (57014 — la base a grossi, cf. les timeouts lecture du webhook). Les
// sauvegardes échouaient EN SILENCE (indicateur sync « erreur » ignoré) : une
// fiche créée apparaissait dans la session puis disparaissait au refresh.
// 400 Ko par shard : chaque écriture repasse très largement sous le timeout.
// ⚠️ DOIT RESTER IDENTIQUE à SHARD_TAILLE de api/kavkom.ts (même découpe).
const TAILLE_SHARD = 400_000; // ~400 Ko de JSON par ligne shard

function idShard(n: number): string {
  return "ent-" + String(n).padStart(4, "0");
}

// ── OPTIMISATION du rechargement (30/11/2026) ──────────────────────────────
// (1) JSON.stringify d'une entreprise MIS EN CACHE par identité d'objet
//     (WeakMap) : une édition inline ne re-sérialise que la fiche modifiée,
//     plus les ~14 700 en entier à chaque sauvegarde.
// (2) Empreinte du dernier contenu CONNU du serveur pour la ligne main et
//     chaque shard (memoBase / memoShards) : initialisées au chargement via
//     initEmpreinte, mises à jour après chaque écriture réussie. sauverEtat
//     ne réécrit QUE les lignes dont le contenu a changé : un rechargement
//     sans modification ne pousse plus RIEN, et l'édition d'une fiche ne
//     réécrit que son shard (~1 Mo) au lieu de toute la base (~13 Mo).
//     Concurrency : le dernier écrit gagne PAR SHARD, strictement meilleur
//     que l'ancien « dernier écrit gagne sur toute la base ».
// (3) Le scan de ménage des shards obsolètes ne tourne que si la découpe
//     change de taille (plus de scan complet à chaque sauvegarde).
const cacheJsonEnt = new WeakMap<object, string>();
const jsonDe = (e: any): string => {
  let s = cacheJsonEnt.get(e);
  if (s === undefined) { s = JSON.stringify(e); cacheJsonEnt.set(e, s); }
  return s;
};

let memoBase = "";
const memoShards = new Map<string, string>(); // id de shard → dernière empreinte connue

function decouperShards(etat: any): { base: any; shards: { id: string; data: any; empreinte: string }[] } {
  const ents: any[] = Array.isArray(etat?.entreprises) ? etat.entreprises : [];
  const base = { ...etat, entreprises: [] as any[] };
  const shards: { id: string; data: any; empreinte: string }[] = [];
  let cur: any[] = [], morceaux: string[] = [], t = 0, n = 0;
  for (const e of ents) {
    const s = jsonDe(e);
    if (cur.length && t + s.length > TAILLE_SHARD) {
      shards.push({ id: idShard(n), data: { entreprises: cur }, empreinte: morceaux.join("\u0000") });
      n++; cur = []; morceaux = []; t = 0;
    }
    cur.push(e); morceaux.push(s); t += s.length;
  }
  if (cur.length) shards.push({ id: idShard(n), data: { entreprises: cur }, empreinte: morceaux.join("\u0000") });
  return { base, shards };
}

/** Mémorise l'état tel qu'il vient d'être LU depuis le serveur : la première
 * sauvegarde suivante ne réécrit rien si aucune modification n'est faite. */
export function initEmpreinte(etat: unknown): void {
  const { base, shards } = decouperShards(etat as any);
  memoBase = JSON.stringify(base);
  memoShards.clear();
  for (const s of shards) memoShards.set(s.id, s.empreinte);
}

/** Charge l'état complet du CRM (main + shards fusionnés). Retourne null si la base est encore vide. */
export async function chargerEtat(): Promise<unknown | null> {
  // 17/12 : si le token a expiré, on le refresh une fois avant de lire (sinon écran d'erreur au chargement)
  try { return await chargerEtatUneFois(); }
  catch (e) {
    const msg = String((e as any)?.message || e).toLowerCase();
    if (/jwt|token|expired|401|403|row-level|not authorized/.test(msg)) {
      try { await supabase.auth.refreshSession(); } catch { /* on retente quand même */ }
      return await chargerEtatUneFois();
    }
    throw e;
  }
}

async function chargerEtatUneFois(): Promise<unknown | null> {
  // ⚠️ L'ancienne lecture unique `.or("id.eq.main,id.like.ent-%")` ramenait la
  // ligne main + TOUS les shards dans UN SEUL flux de plusieurs Mo : à mesure
  // que la base grossissait, Supabase a commencé à répondre 500 par
  // intermittence (« Impossible de charger le CRM » au rechargement).
  // Lecture éclatée : la ligne `main` seule (petite), puis la liste des IDs
  // de shards (requête légère sans colonne data), puis chaque shard
  // SÉPARÉMENT (~1 Mo max par requête, TOUS EN PARALLÈLE). Jamais de flux géant.
  const { data: dMain, error: eMain } = await supabase
    .from("crm_etat")
    .select("id,data")
    .eq("id", "main")
    .limit(1);
  if (eMain) throw new Error(eMain.message);
  const main = ((dMain || [])[0] as LigneEtat | undefined);
  if (!main) return null;
  const etat: any = (main.data || {}) as any;
  const vus = new Set<string>();
  const ents: any[] = [];
  const ajouter = (liste: any[]) => {
    for (const e of liste || []) {
      if (e && e.id && !vus.has(e.id)) { vus.add(e.id); ents.push(e); }
    }
  };
  ajouter(Array.isArray(etat.entreprises) ? etat.entreprises : []);
  // IDs des shards, triés lexicographiquement (ent-0000 … ent-9999).
  const { data: dIds, error: eIds } = await supabase
    .from("crm_etat")
    .select("id")
    .like("id", "ent-%")
    .order("id");
  if (eIds) throw new Error(eIds.message);
  const ids = ((dIds || []) as { id: string }[]).map((x) => x.id);
  // Les shards TOUS EN PARALLÈLE (une requête ~1 Mo chacun) : les lots de 5
  // séquentiels triplaient le temps de rechargement à froid. Si l'un échoue,
  // on retente UNE fois (limite de débit passagère) avant d'abandonner.
  const resultats = await Promise.all(ids.map(async (id) => {
    for (let essai = 0; essai < 2; essai++) {
      const { data: dS, error: eS } = await supabase
        .from("crm_etat")
        .select("data")
        .eq("id", id)
        .limit(1);
      if (!eS) return ((dS || [])[0] as any)?.data;
      if (essai === 1) throw new Error("shard " + id + " : " + eS.message);
      await new Promise((r) => setTimeout(r, 800));
    }
  }));
  for (const d of resultats) ajouter(((d as any) || {}).entreprises);
  etat.entreprises = ents;
  return etat;
}

/** Sauvegarde l'état en shards (main + ent-NNNN) en ne réécrivant QUE CE QUI
 * A CHANGÉ (diff contre memoBase/memoShards), puis supprime les shards
 * obsolètes si la découpe a changé de taille. Rien n'a changé → zéro requête. */
/** Sauvegarde avec RETRY : la 1re tentative peut échouer sur un timeout
 * passager (57014) — on retente UNE fois avant d'abandonner. */
export async function sauverEtat(etat: unknown): Promise<void> {
  // 17/12 : sur erreur d'auth (JWT expiré -> 401/403 RLS, cas fréquent d'un compte
  // resté ouvert longtemps), on tente un refreshSession() puis on réessaie.
  // 4 tentatives avec backoff. Sans ça, la sauvegarde échouait en silence et la
  // modification disparaissait au rechargement.
  for (let essai = 0; ; essai++) {
    try { return await sauverEtatUneFois(etat); }
    catch (e) {
      const msg = String((e as any)?.message || e).toLowerCase();
      const authErr = /jwt|token|expired|401|403|row-level|row level security|not authorized|invalid api key/.test(msg);
      if (authErr) { try { await supabase.auth.refreshSession(); } catch { /* le retry dira */ } }
      if (essai >= 3) throw e;
      await new Promise((r) => setTimeout(r, 900 * (essai + 1)));
    }
  }
}

// 14/12 — FUSION PAR ID À LA SAUVEGARDE (anti perte en multi-utilisateur) :
// avant d'écrire une ligne modifiée, on relit la ligne distante et on fusionne
// les tableaux par id (nous gagnons sur conflit, les entrées distantes
// inconnues de nous sont CONSERVÉES). Un onglet ouvert en parallèle ne peut
// plus écraser une fiche/contact créé entre-temps par un collègue.
// (Limite connue : une suppression chez nous ne supprime pas chez l'autre —
// la donnée conservée vaut mieux que la donnée perdue.)
// 17/12 : résolution de conflit par timestamp maj — si les deux versions ont un
// champ maj, c'est la PLUS RÉCENTE qui gagne (et plus « nous » systématiquement) :
// un onglet ouvert en parallèle avec une vieille date ne peut plus écraser la
// modif récente d'un collègue.
const fusionId = (moi: any[], lui: any[]): any[] => {
  const m = new Map<string, any>();
  for (const x of lui || []) if (x && x.id != null) m.set(String(x.id), x);
  for (const x of moi || []) if (x && x.id != null) {
    const k = String(x.id);
    const old = m.get(k);
    // 17/12 : un maj, même d'un seul côté, gagne (le plus récent). Sans maj des deux côtés, « nous » gagne (comportement historique).
    if (old && x.maj && (!old.maj || String(x.maj) > String(old.maj))) { m.set(k, x); continue; }
    if (old && old.maj && !x.maj) continue; // l'autre a un maj plus récent (ou maj), nous n'avons rien de récent
    m.set(k, x);
  }
  return [...m.values()];
};
// Fusion des entreprises : champs par défaut « nous », mais les ACTIVITÉS sont
// fusionnées par id (avec maj) pour ne pas perdre une tâche modifiée ailleurs.
const fusionEntreprises = (moi: any[], lui: any[]): any[] => {
  const m = new Map<string, any>();
  for (const x of lui || []) if (x && x.id != null) m.set(String(x.id), x);
  for (const x of moi || []) if (x && x.id != null) {
    const k = String(x.id);
    const old = m.get(k);
    if (!old) { m.set(k, x); continue; }
    if (x.maj && (!old.maj || String(x.maj) > String(old.maj))) { m.set(k, { ...old, ...x, activites: fusionId(x.activites || [], old.activites || []) }); continue; }
    if (old.maj && !x.maj) continue;
    m.set(k, { ...old, ...x, activites: fusionId(x.activites || [], old.activites || []) });
  }
  return [...m.values()];
};

async function sauverEtatUneFois(etat: unknown): Promise<void> {
  const { base, shards } = decouperShards(etat);
  const maj = new Date().toISOString();
  const jBase = JSON.stringify(base);
  const baseChange = jBase !== memoBase;
  const shardsChanges = shards.filter((s) => s.empreinte !== memoShards.get(s.id));
  if (!baseChange && !shardsChanges.length) return; // rien n'a changé : zéro écriture
  if (baseChange) {
    // Fusion de main : on relit la ligne distante et on merge les tableaux par id
    const { data: dMain } = await supabase.from("crm_etat").select("data").eq("id", "main").limit(1);
    const dist: any = ((dMain || [])[0] as any)?.data || {};
    const baseF = {
      ...dist, ...base,
      entreprises: [],
      contacts: fusionId(base.contacts, dist.contacts),
      deals: fusionId(base.deals, dist.deals),
      modelesMailDevis: base.modelesMailDevis || dist.modelesMailDevis ? fusionId(base.modelesMailDevis, dist.modelesMailDevis) : undefined,
      documentsDevis: base.documentsDevis || dist.documentsDevis ? fusionId(base.documentsDevis, dist.documentsDevis) : undefined,
    };
    const { error: e1 } = await supabase
      .from("crm_etat")
      .upsert({ id: "main", data: baseF, maj });
    if (e1) throw new Error(e1.message);
  }
  if (shardsChanges.length) {
    const res = await Promise.all(
      shardsChanges.map(async (s) => {
        // Fusion du shard : entreprises distantes inconnues de nous conservées
        const { data: dS } = await supabase.from("crm_etat").select("data").eq("id", s.id).limit(1);
        const distS: any = ((dS || [])[0] as any)?.data || {};
        const dataF = { ...distS, entreprises: fusionEntreprises(s.data.entreprises, distS.entreprises) };
        return supabase.from("crm_etat").upsert({ id: s.id, data: dataF, maj });
      })
    );
    const err = res.find((r) => r.error);
    if (err && err.error) throw new Error(err.error.message);
  }
  // Ménage : supprime les shards qui ne sont plus dans la nouvelle découpe —
  // uniquement quand la découpe change de taille (plus de scan complet à chaque save).
  if (memoShards.size !== shards.length) {
    const { data: exist, error: e2 } = await supabase
      .from("crm_etat")
      .select("id")
      .like("id", "ent-%");
    // 17/12 garde-fou : si le serveur contient PLUS de shards que notre découpe,
    // notre état local est incomplet (chargement partiel) -> on ne supprime RIEN.
    if (!e2 && exist && exist.length && exist.length <= shards.length) {
      const gards = new Set(shards.map((s) => s.id));
      const stale = (exist as { id: string }[]).map((x) => x.id).filter((id) => !gards.has(id));
      if (stale.length) await supabase.from("crm_etat").delete().in("id", stale);
    }
  }
  memoBase = jBase;
  for (const s of shards) memoShards.set(s.id, s.empreinte);
}
