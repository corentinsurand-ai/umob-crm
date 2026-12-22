// ── /api/recherche-entreprise — proxy vers l'API publique Recherche d'entreprises (DINUM) ──
// GET ?q=<siren ou nom>&per_page=5  → même JSON que l'API amont { results: [...] }
// Appel serveur (Vercel) au lieu du navigateur : évite les erreurs réseau/CORS côté client.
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
      const where = estSiren ? "siren='" + terme + "'" : "denominationunitelegale LIKE '%" + terme.toUpperCase().replace(/'/g, "") + "%'";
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
        const results = (js2.results || []).map((x: any) => ({
          siren: String(x.siren || ""),
          denomination: String(x.denominationunitelegale || ""),
          nom_complet: String(x.denominationunitelegale || "") + (x.enseigne ? " (" + x.enseigne + ")" : ""),
          enseigne: String(x.enseigne || ""),
          etat_administratif: String(x.etatadministratifunitelegale || "A"),
          section_activite_principale: String(x.activiteprincipaleunitelegale || "").slice(0, 1),
          activite_principale: String(x.activiteprincipaleunitelegale || ""),
          siege: {
            nom_commercial: String(x.enseigne || ""),
            liste_enseignes: x.enseigne ? [String(x.enseigne)] : [],
            adresse: [x.numeroetvoieetablissement, x.complementadresseetablissement, x.codepostaletablissement, x.libellecommuneetablissement].filter(Boolean).join(" "),
            code_postal: String(x.codepostaletablissement || ""),
            libelle_commune: String(x.libellecommuneetablissement || ""),
          },
          dirigeants: [],
        }));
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
