// ── /api/recherche-entreprise — proxy vers l'API publique Recherche d'entreprises (DINUM) ──
// GET ?q=<siren ou nom>&per_page=5  → même JSON que l'API amont { results: [...] }
// Appel serveur (Vercel) au lieu du navigateur : évite les erreurs réseau/CORS côté client.
const x0 = (v: any) => String(v || "").trim();
function enseignesOf(x: any): string[] {
  return [x0(x.enseigne1etablissement), x0(x.enseigne2etablissement), x0(x.enseigne3etablissement)].filter(Boolean);
}
export default async function handler(req: any, res: any) {
  try {
    const q = new URL(req.url || "/", "http://localhost").searchParams;
    const terme = String(q.get("q") || "").trim();
    if (!terme) return res.status(400).json({ erreur: "q requis" });
    const per = Math.min(20, Math.max(1, Number(q.get("per_page")) || 5));
    const extra = q.get("personne_physique") === "true" ? "&personne_physique=true" : q.get("personne_morale") === "true" ? "&personne_morale=true" : "";
    const tries: any[] = [];
    const qEnc = encodeURIComponent(terme);
    const estSiren = /^\d{9}$/.test(terme);
    // (1) API officielle DINUM (bloquée depuis certains IPs cloud -> 503)
    const upstreams = [
      "https://recherche-entreprises.api.gouv.fr/search?q=" + qEnc + "&per_page=" + per + extra,
    ];
    for (const url of upstreams) {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 10000);
      try {
        const rep = await fetch(url, { signal: ctrl.signal, headers: { Accept: "application/json", "User-Agent": "umob-crm/1.0 (contact: corentin@umob.fr)" } });
        const body = await rep.text();
        clearTimeout(to);
        tries.push({ url: url.slice(0, 90), status: rep.status });
        if (rep.ok) return res.status(200).json(JSON.parse(body));
      } catch (e: any) {
        clearTimeout(to);
        tries.push({ url: url.slice(0, 90), erreur: String(e?.message || e), name: String((e as any)?.name || "") });
      }
    }
    // (2) Secours : OpenDataSoft (base SIRENE v3 INSEE, gratuite, sans clé)
    try {
      const T = terme.toUpperCase().replace(/'/g, "");
      const where = estSiren
        ? "siren='" + terme + "' AND etablissementsiege='oui'"
        : "etablissementsiege='oui' AND (denominationunitelegale LIKE '%" + T + "%' OR enseigne1etablissement LIKE '%" + T + "%' OR denominationusuelle1unitelegale LIKE '%" + T + "%')";
      const ods = "https://public.opendatasoft.com/api/explore/v2.1/catalog/datasets/economicref-france-sirene-v3/records?where=" + encodeURIComponent(where) + "&limit=" + per + "&select=*";
      const ctrl2 = new AbortController();
      const to2 = setTimeout(() => ctrl2.abort(), 10000);
      const rep2 = await fetch(ods, { signal: ctrl2.signal, headers: { Accept: "application/json" } });
      const body2 = await rep2.text();
      clearTimeout(to2);
      tries.push({ url: "opendatasoft sirene_v3", status: rep2.status, body: body2.slice(0, 400) });
      if (rep2.ok) {
        const js2 = JSON.parse(body2);
        if (q.get("debug") === "1") return res.status(200).json({ source: "ods", raw: js2 });
        const enseignes = [x0(x.enseigne1etablissement), x0(x.enseigne2etablissement), x0(x.enseigne3etablissement)].filter(Boolean);
        const results = (js2.results || []).map((x: any) => {
          const den = String(x.denominationunitelegale || "");
          const ens = String(x.enseigne1etablissement || x.denominationusuelleetablissement || "");
          const naf = String(x.activiteprincipaleunitelegale || "");
          return {
            siren: String(x.siren || ""),
            denomination: den,
            nom_complet: den + (ens ? " (" + ens + ")" : ""),
            enseigne: ens,
            etat_administratif: String(x.etatadministratifunitelegale || "").toLowerCase().startsWith("a") ? "A" : "C",
            section_activite_principale: naf.slice(0, 2),
            activite_principale: naf,
            siege: {
              nom_commercial: ens,
              liste_enseignes: enseignesOf(x),
              adresse: [x.numerovoieetablissement, x.typevoieetablissement, x.libellevoieetablissement, x.complementadresseetablissement, x.codepostaletablissement, x.libellecommuneetablissement].filter(Boolean).join(" "),
              code_postal: String(x.codepostaletablissement || ""),
              libelle_commune: String(x.libellecommuneetablissement || ""),
            },
            dirigeants: [],
          };
        });
        return res.status(200).json({ results, source: "ods" });
      }
    } catch (e: any) {
      tries.push({ url: "opendatasoft", erreur: String(e?.message || e) });
    }
    // 22/12 : debug visible en 200 pour lire le détail depuis un navigateur
    if (q.get("debug") === "1") return res.status(200).json({ erreur: "tous les upstreams ont échoué", tries });
    return res.status(502).json({ erreur: "API amont injoignable", tries });
  } catch (e: any) {
    const abort = String((e as any)?.name || "") === "AbortError";
    return res.status(502).json({ erreur: abort ? "API amont : délai dépassé" : String(e?.message || e) });
  }
}
