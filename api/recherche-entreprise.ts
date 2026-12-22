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
    const upstreams = [
      "https://recherche-entreprises.api.gouv.fr/search?q=" + encodeURIComponent(terme) + "&per_page=" + per + extra,
      "https://recherche-entreprises.api.gouv.fr/search?q=" + encodeURIComponent(terme) + "&per_page=" + per + extra + "&redirect=false",
    ];
    for (const url of upstreams) {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 10000);
      try {
        const rep = await fetch(url, { signal: ctrl.signal, headers: { Accept: "application/json", "User-Agent": "umob-crm/1.0 (contact: corentin@umob.fr)" } });
        const body = await rep.text();
        clearTimeout(to);
        tries.push({ url: url.slice(0, 90), status: rep.status, body: body.slice(0, 200) });
        if (rep.ok) return res.status(200).json(JSON.parse(body));
      } catch (e: any) {
        clearTimeout(to);
        tries.push({ url: url.slice(0, 90), erreur: String(e?.message || e), name: String((e as any)?.name || "") });
      }
    }
    // 22/12 : debug visible en 200 pour lire le détail depuis un navigateur
    if (q.get("debug") === "1") return res.status(200).json({ erreur: "tous les upstreams ont échoué", tries });
    return res.status(502).json({ erreur: "API amont injoignable", tries });
  } catch (e: any) {
    const abort = String((e as any)?.name || "") === "AbortError";
    return res.status(502).json({ erreur: abort ? "API amont : délai dépassé" : String(e?.message || e) });
  }
}
