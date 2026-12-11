import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Branche le dossier « generateur key » : son .venv contient déjà solders + eth_account.
// On appelle wallet_generator.py qui génère de vraies paires de clés SOL + ETH et
// renvoie le message HTML (message.html) prêt pour Telegram.
const GENERATOR_DIR = process.env.GENERATOR_DIR ?? "/Users/vlxntn/Documents/generateur key";
const PYTHON = join(GENERATOR_DIR, ".venv/bin/python");
const SCRIPT = join(GENERATOR_DIR, "wallet_generator.py");
const SETTINGS = join(GENERATOR_DIR, "settings.json");

// Le message de wallets s'auto-supprime au bout de 5 minutes (comme dans le générateur).
export const AUTO_DELETE_MS = 5 * 60 * 1000;
// Identifiant du bouton sous le message (BUTTON_CALLBACK côté Python).
export const WALLET_BUTTON_CALLBACK = "open_menu";

export type Wallet = {
  message: string;
  solAddress: string;
  ethAddress: string;
  solSecret: string;
  ethSecret: string;
};

export function buildWallet(): Promise<Wallet> {
  return new Promise((resolve, reject) => {
    const py = spawn(PYTHON, ["-I", SCRIPT], { cwd: GENERATOR_DIR });
    let out = "";
    let err = "";
    py.stdout.on("data", (d) => (out += d));
    py.stderr.on("data", (d) => (err += d));
    py.on("error", reject);
    py.on("close", (code) => {
      if (code !== 0) return reject(new Error(err.trim() || `python a quitté avec le code ${code}`));
      const message = out.trim();
      // Les adresses sont dans les liens du message : on les récupère pour les réutiliser.
      const solAddress = message.match(/solscan\.io\/account\/([1-9A-HJ-NP-Za-km-z]+)/)?.[1] ?? "";
      const ethAddress = message.match(/etherscan\.io\/address\/(0x[0-9a-fA-F]{40})/)?.[1] ?? "";
      // Les clés privées suivent chacune « Private Key</u>: » ; la 1re est celle de SOL.
      const secrets = [...message.matchAll(/Private Key<\/u>:\s*<code>([^<]+)<\/code>/g)];
      const solSecret = secrets[0]?.[1] ?? "";
      const ethSecret = secrets[1]?.[1] ?? "";
      resolve({ message, solAddress, ethAddress, solSecret, ethSecret });
    });
  });
}

// Importe un wallet Solana depuis une clé privée (base58 Phantom ou tableau Solflare).
// Dérive l'adresse publique et renvoie la clé secrète normalisée en base58.
export function importSolWallet(key: string): Promise<{ address: string; secret: string }> {
  const code = [
    "import sys, json",
    "from solders.keypair import Keypair",
    "raw = sys.stdin.read().strip()",
    "kp = Keypair.from_bytes(bytes(json.loads(raw))) if raw.startswith('[') else Keypair.from_base58_string(raw)",
    "print(str(kp.pubkey()))",
    "print(str(kp))",
  ].join("\n");
  return new Promise((resolve, reject) => {
    const py = spawn(PYTHON, ["-I", "-c", code], { cwd: GENERATOR_DIR });
    let out = "";
    let err = "";
    py.stdout.on("data", (d) => (out += d));
    py.stderr.on("data", (d) => (err += d));
    py.on("error", reject);
    py.on("close", (c) => {
      if (c !== 0) return reject(new Error(err.trim() || "clé invalide"));
      const [address, secret] = out.trim().split("\n");
      if (!address || !secret) return reject(new Error("dérivation impossible"));
      resolve({ address, secret });
    });
    py.stdin.end(key.trim());
  });
}

// Texte du bouton, modifiable dans generateur key/settings.json.
export function getWalletButtonText(): string {
  try {
    return JSON.parse(readFileSync(SETTINGS, "utf8")).button_text || "Start Trading";
  } catch {
    return "Start Trading";
  }
}
