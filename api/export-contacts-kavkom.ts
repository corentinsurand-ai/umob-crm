// ── /api/export-contacts-kavkom — CSV des contacts du CRM, prêt pour l'import Kavkom ──
// GET ?secret=ADMIN_SECRET   → text/csv (UTF-8 BOM, séparateur ;)
// Colonnes : prenom;nom;entreprise;telephone(+33…);email;ville;tags
// Import côté Kavkom : Audiences > Contacts > Importer > mapper les champs > Démarrer l'import.
function baseRest(sup: string) { return sup.replace(/\/+$/, "").replace(/\/rest\/v1$/, ""); }
function telInt(t: string): string {
  const d = String(t || "").replace(/\D/g, "");
  if (!d) return "";
  if (d.startsWith("33") && d.length === 11) return "+" + d;
  if (d.startsWith("0") && d.length === 10) return "+33" + d.slice(1);
  return d.length > 8 ? "+" + d : d;
}
function csvCell(v: any): string {
  const s = String(v ?? "").replace(/"/g, '""');
  return '"' + s + '"';
}
export default async function handler(req: any, res: any) {
  try {
    const q = new URL(req.url || "/", "http://localhost").searchParams;
    const secret = process.env.ADMIN_SECRET || "";
    if (!secret || q.get("secret") !== secret) return res.status(403).json({ ok: false, erreur: "secret invalide" });
    const sup = baseRest(process.env.SUPABASE_URL || "");
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
    const h = { apikey: key, Authorization: "Bearer " + key };
    const r = await fetch(sup + "/rest/v1/crm_etat?select=id,data&or=(id.eq.main,id.like.ent-%25)", { headers: h });
    if (!r.ok) return res.status(502).json({ ok: false, erreur: "lecture " + r.status });
    const rows: any[] = await r.json();
    const main = rows.find((x) => x.id === "main");
    const etat: any = main?.data || {};
    const ents: any[] = [...(etat.entreprises || [])];
    const vus = new Set(etat.entreprises?.map((e: any) => e.id) || []);
    for (const s of rows.filter((x) => x.id !== "main" && String(x.id).startsWith("ent-")).sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
      for (const e of (s.data || {}).entreprises || []) if (e?.id && !vus.has(e.id)) { vus.add(e.id); ents.push(e); }
    }
    const contacts: any[] = Array.isArray(etat.contacts) ? etat.contacts : [];
    const entById = new Map(ents.map((e) => [e.id, e]));
    const lignes: string[] = ['"prenom";"nom";"entreprise";"telephone";"email";"ville";"tags"'];
    const vusTel = new Set<string>();
    const push = (prenom: string, nom: string, ent: any, tel: string, email: string, ville: string, tag: string) => {
      const ti = telInt(tel);
      if (!ti || vusTel.has(ti)) return;
      vusTel.add(ti);
      lignes.push([csvCell(prenom), csvCell(nom), csvCell(ent ? (ent.nomCommercial || ent.nom || "") : ""), csvCell(ti), csvCell(email), csvCell(ville || (ent?.ville || "")), csvCell(tag)].join(";"));
    };
    for (const c of contacts) {
      const entsC = (c.entrepriseIds || []).map((id: string) => entById.get(id)).filter(Boolean);
      const ent = entsC[0];
      push(c.prenom || "", c.nom || "", ent, c.tel || "", c.email || "", ent?.ville || c.ville || "", "CRM");
      if (!c.tel && ent?.tel) push("", ent.nomCommercial || ent.nom || "", ent, ent.tel, c.email || "", ent.ville || "", "CRM");
    }
    for (const e of ents) if (e.tel) push("", e.nomCommercial || e.nom || "", e, e.tel, e.email || "", e.ville || "", "CRM");
    const csv = "\uFEFF" + lignes.join("\r\n") + "\r\n";
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="contacts-crm-kavkom.csv"');
    return res.status(200).send(csv);
  } catch (e: any) {
    return res.status(500).json({ ok: false, erreur: String(e?.message || e) });
  }
}
