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
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 12000);
    const rep = await fetch("https://recherche-entreprises.api.gouv.fr/search?q=" + encodeURIComponent(terme) + "&per_page=" + per + extra, { signal: ctrl.signal, headers: { Accept: "application/json" } });
    clearTimeout(to);
    if (!rep.ok) return res.status(502).json({ erreur: "API amont HTTP " + rep.status });
    const js = await rep.json();
    return res.status(200).json(js);
  } catch (e: any) {
    const abort = String((e as any)?.name || "") === "AbortError";
    return res.status(502).json({ erreur: abort ? "API amont : délai dépassé" : String(e?.message || e) });
  }
}
