import { createServer } from "node:http";
import type { Bot } from "grammy";
import { getMessages, saveMessages, getStartMedia, saveStartMedia, deleteStartMedia, type Messages } from "./messages.js";
import { basename } from "node:path";

const PORT = 4321;

const page = (current: string, msgs: Messages, notice = "") => `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Message d'accueil du bot</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; background: #f4f4f5; margin: 0; padding: 40px 16px; color: #18181b; }
  main { max-width: 560px; margin: 0 auto; background: #fff; border-radius: 12px; padding: 28px; box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  h1 { font-size: 20px; margin: 0 0 6px; }
  p { color: #52525b; margin: 0 0 18px; line-height: 1.5; }
  textarea { width: 100%; box-sizing: border-box; min-height: 110px; font: inherit; font-size: 15px; padding: 12px; border: 1px solid #d4d4d8; border-radius: 8px; resize: vertical; }
  textarea:focus { outline: 2px solid #2481cc; border-color: transparent; }
  .row { display: flex; justify-content: space-between; align-items: center; margin-top: 12px; }
  .count { display: block; text-align: right; font-size: 13px; color: #71717a; margin: 4px 0 24px; }
  label { display: block; font-weight: 600; margin-bottom: 4px; }
  p { font-size: 14px; }
  code { background: #f4f4f5; padding: 1px 5px; border-radius: 4px; }
  button { background: #2481cc; color: #fff; border: 0; border-radius: 8px; padding: 10px 20px; font-size: 15px; cursor: pointer; }
  button:hover { background: #1c6fb0; }
  .help { background: #f4f4f5; border-radius: 8px; padding: 12px; font-size: 13px; line-height: 1.8; color: #3f3f46; }
  hr { border: 0; border-top: 1px solid #e4e4e7; margin: 28px 0; }
  button.secondary { background: #e4e4e7; color: #18181b; margin-right: 6px; }
  .notice { background: #dcfce7; color: #166534; padding: 10px 12px; border-radius: 8px; margin-bottom: 16px; }
  .notice.err { background: #fee2e2; color: #991b1b; }
</style>
</head>
<body>
<main>
  <h1>Textes du bot</h1>
  ${notice}
  <form method="post">
    <label>1. Avant « Démarrer »</label>
    <p>S'affiche au-dessus du bouton « Démarrer », avant que quelqu'un lance le bot.</p>
    <textarea name="description" maxlength="512" placeholder="Écris ton message ici…">${escapeHtml(current)}</textarea>
    <span class="count"></span>

    <label>2. Après « Démarrer »</label>
    <p>Envoyé quand quelqu'un clique sur Démarrer, avec le bouton « Continue » en dessous. <code>{prenom}</code> est remplacé par le prénom de la personne.</p>
    <textarea name="start" maxlength="${getStartMedia() ? 1024 : 4096}" placeholder="Écris ton message ici…">${escapeHtml(msgs.start)}</textarea>
    <span class="count"></span>

    <label>3. Après « Continue »</label>
    <p>Envoyé quand quelqu'un clique sur le bouton « Continue ».</p>
    <textarea name="continue" maxlength="4096" placeholder="Écris ton message ici…">${escapeHtml(msgs.continue)}</textarea>
    <span class="count"></span>

    <div class="help">
      <b>Mise en forme</b> (messages 2 et 3) :<br>
      <code>&lt;b&gt;gras&lt;/b&gt;</code> · <code>&lt;i&gt;italique&lt;/i&gt;</code> · <code>&lt;u&gt;souligné&lt;/u&gt;</code> ·
      <code>&lt;a href="https://exemple.com"&gt;lien&lt;/a&gt;</code><br>
      Les retours à la ligne sont gardés tels quels.
    </div>

    <div class="row"><span></span><button type="submit">Enregistrer les textes</button></div>
  </form>

  <hr>
  <label>Vidéo ou image au-dessus du message 2</label>
  <p>${(() => { const m = getStartMedia(); return m
      ? `Actuel : <b>${escapeHtml(basename(m.path))}</b>. Avec une vidéo ou une image, le message 2 est limité à 1024 caractères (règle de Telegram).`
      : "Aucune pour l'instant : le message 2 est envoyé en texte seul."; })()}
    Formats : MP4 ou GIF (lu en boucle, sans son), JPG, PNG, WEBP. 50 Mo maximum.</p>
  <div class="row">
    <input type="file" id="media" accept=".mp4,.gif,.jpg,.jpeg,.png,.webp">
    <span>
      ${getStartMedia() ? '<button type="button" class="secondary" id="del">Retirer</button>' : ""}
      <button type="button" id="up">Envoyer</button>
    </span>
  </div>
</main>
<script>
  const go = (r) => r.text().then((h) => { document.open(); document.write(h); document.close(); });
  document.getElementById("up").onclick = () => {
    const f = document.getElementById("media").files[0];
    if (!f) return alert("Choisis d'abord un fichier.");
    fetch("/media?name=" + encodeURIComponent(f.name), { method: "POST", body: f }).then(go);
  };
  const del = document.getElementById("del");
  if (del) del.onclick = () => fetch("/media?delete=1", { method: "POST" }).then(go);
  document.querySelectorAll("textarea").forEach((d) => {
    const c = d.nextElementSibling;
    const upd = () => c.textContent = d.value.length + " / " + d.maxLength;
    d.addEventListener("input", upd); upd();
  });
</script>
</body>
</html>`;

function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function startAdmin(bot: Bot) {
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    try {
      let notice = "";
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "POST" && url.pathname === "/media") {
        if (url.searchParams.has("delete")) {
          deleteStartMedia();
          notice = `<div class="notice">Vidéo / image retirée.</div>`;
        } else {
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 50 * 1024 * 1024) throw new Error("Fichier trop lourd (50 Mo maximum pour Telegram)");
            chunks.push(chunk);
          }
          saveStartMedia(url.searchParams.get("name") ?? "", Buffer.concat(chunks));
          notice = `<div class="notice">Envoyé ! Tape /start dans le bot pour voir le résultat.</div>`;
        }
      } else if (req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        const form = new URLSearchParams(body);
        const field = (name: string, max: number) => (form.get(name) ?? "").replace(/\r\n/g, "\n").slice(0, max);
        const old = getMessages();
        // Telegram refuse un message vide : on garde l'ancien texte si le champ est vidé
        saveMessages({
          start: field("start", getStartMedia() ? 1024 : 4096).trim() || old.start,
          continue: field("continue", 4096).trim() || old.continue,
        });
        await bot.api.setMyDescription(field("description", 512));
        notice = `<div class="notice">Enregistré ! Les messages 2 et 3 changent tout de suite. Pour le 1, supprime la conversation avec le bot puis rouvre-le.</div>`;
      }
      const { description } = await bot.api.getMyDescription();
      res.end(page(description, getMessages(), notice));
    } catch (e) {
      res.end(page("", getMessages(), `<div class="notice err">Erreur : ${escapeHtml(String(e))}</div>`));
    }
  });
  // 127.0.0.1 : la page n'est accessible que depuis ton ordinateur
  server.listen(PORT, "127.0.0.1", () =>
    console.log(`Page du message d'accueil : http://127.0.0.1:${PORT}`)
  );
}
