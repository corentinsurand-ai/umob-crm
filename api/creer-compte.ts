// ── /api/creer-compte — création d'un compte CRM (Supabase Auth, admin) ──────
// GET ?secret=...&email=...&mdp=...
// Protégé par la variable d'env ADMIN_SECRET (à définir dans Vercel, prod) :
// sans correspondance, rien n'est créé. Le mot de passe n'est jamais logué.
export default async function handler(req: any, res: any) {
  try {
    const q = new URL(req.url || "/", "http://localhost").searchParams;
    const secret = process.env.ADMIN_SECRET || "";
    if (!secret || q.get("secret") !== secret) return res.status(403).json({ ok: false, erreur: "secret invalide" });
    const email = (q.get("email") || "").trim().toLowerCase();
    const password = q.get("mdp") || "";
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ ok: false, erreur: "email invalide" });
    if (password.length < 8) return res.status(400).json({ ok: false, erreur: "mdp >= 8 caracteres requis" });
    const sup = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
    if (!sup || !key) return res.status(503).json({ ok: false, erreur: "env Supabase manquante" });
    const r = await fetch(sup + "/auth/v1/admin/users", {
      method: "POST",
      headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, email_confirm: true }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ ok: false, erreur: data?.msg || data?.message || ("HTTP " + r.status) });
    return res.status(200).json({ ok: true, email, userId: data?.id, date: new Date().toISOString() });
  } catch (e: any) {
    return res.status(500).json({ ok: false, erreur: String(e?.message || e) });
  }
}
