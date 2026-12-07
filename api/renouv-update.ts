// ===================== ÉCRITURE DU SUIVI COMMERCIAL DANS LE SHEET =====================
// Le CRM (vue 🔄 Renouvellements) POSTe ici le suivi d'un dossier :
//   { dossier, commercial, statutRetour, retour, dateSignature, signeApres, dateRelance }
// On transmet au script Apps Script installé DANS le Sheet « Base contrats U'MOB »
// (onglets Renouvellements ET Relocations — champ « feuille » du payload,
// "Renouvellements" par défaut), qui retrouve la ligne par n° de dossier et écrit les
// 6 colonnes Commercial → Date de relance (V à AB).
// Variables d'environnement Vercel :
//   RENOUV_SCRIPT_URL = URL /exec du déploiement Apps Script
//   RENOV_SECRET      = secret partagé (même valeur que dans le script Apps Script)
// Réponses : 200 {ok:true} · 405 (pas POST) · 422 (dossier manquant) ·
//            500 (RENOUV_SCRIPT_URL absente) · 502 (script introuvable / secret KO).
export default async function handler(req: any, res: any) {
  res.setHeader("Content-Type", "application/json");
  if (req.method !== "POST") {
    res.status(405).json({ ok: false, erreur: "POST requis" });
    return;
  }
  const dossier = String((req.body && req.body.dossier) || "").trim();
  if (!dossier) {
    res.status(422).json({ ok: false, erreur: "dossier manquant" });
    return;
  }
  const url = process.env.RENOUV_SCRIPT_URL;
  if (!url) {
    res.status(500).json({ ok: false, erreur: "RENOUV_SCRIPT_URL non configuré (Vercel > Settings > Environment Variables) — suis les étapes du script Apps Script du Sheet « Base contrats »" });
    return;
  }
  const secret = process.env.RENOV_SECRET || "";
  try {
    // Apps Script exige Content-Type text/plain (sinon préflight CORS impossible côté /exec).
    const rep = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ ...req.body, dossier, secret }),
      redirect: "follow",
    });
    const texte = await rep.text();
    let json: any = null;
    try { json = JSON.parse(texte); } catch { /* le script renvoie du JSON, mais on reste robuste */ }
    if (!rep.ok) {
      res.status(502).json({ ok: false, erreur: "script HTTP " + rep.status, script: texte.slice(0, 300) });
      return;
    }
    if (json && json.ok === false) {
      res.status(502).json({ ok: false, erreur: json.erreur || "refusé par le script", script: texte.slice(0, 300) });
      return;
    }
    res.status(200).json({ ok: true, ligne: json ? json.ligne : undefined });
  } catch (err: any) {
    res.status(502).json({ ok: false, erreur: String((err && err.message) || err) });
  }
}
