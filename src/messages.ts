import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Textes envoyés par le bot, modifiables depuis la page admin.
// Ils sont enregistrés dans data/messages.json pour survivre aux redémarrages.
const FILE = new URL("../data/messages.json", import.meta.url);

export type Messages = { start: string; continue: string };

const defaults: Messages = {
  start: "Salut {prenom} ! Le bot est en ligne.",
  continue: "C'est parti ! Tape /help pour voir les commandes.",
};

export function getMessages(): Messages {
  try {
    return { ...defaults, ...JSON.parse(readFileSync(FILE, "utf8")) };
  } catch {
    return { ...defaults };
  }
}

export function saveMessages(m: Messages) {
  mkdirSync(new URL("../data/", import.meta.url), { recursive: true });
  writeFileSync(FILE, JSON.stringify(m, null, 2));
}

// Vidéo / GIF / image affichée au-dessus du message « Après Démarrer »
const DATA = new URL("../data/", import.meta.url);
const MEDIA_EXT = ["mp4", "gif", "jpg", "jpeg", "png", "webp"];

export function getStartMedia(): { path: string; kind: "animation" | "photo" } | null {
  for (const ext of MEDIA_EXT) {
    const url = new URL(`start-media.${ext}`, DATA);
    if (existsSync(url)) {
      return { path: fileURLToPath(url), kind: ext === "mp4" || ext === "gif" ? "animation" : "photo" };
    }
  }
  return null;
}

export function saveStartMedia(filename: string, bytes: Buffer) {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  if (!MEDIA_EXT.includes(ext)) throw new Error(`Format non accepté (.${ext}). Utilise : ${MEDIA_EXT.join(", ")}`);
  deleteStartMedia();
  mkdirSync(DATA, { recursive: true });
  writeFileSync(new URL(`start-media.${ext}`, DATA), bytes);
}

export function deleteStartMedia() {
  for (const ext of MEDIA_EXT) rmSync(new URL(`start-media.${ext}`, DATA), { force: true });
}
