/** OpenBuild on the phone: the local API plus a web page, paired with a one-time code. */
import { createInterface } from "node:readline";
import { API_PORT, startApi } from "./agent/api.js";
import { qrTerminal } from "./agent/qr.js";
import { expose, pairing, privateAddress } from "./agent/remote.js";

const USAGE = `usage: npx tsx tools/remote.ts [--workspace DIR] [--port N] [--provider ID] [--model NAME]
       [--lang en|pt] [--lan IP] [--host NAME] [--qr]
  --lan IP     also listen on this private (LAN or Tailscale) IPv4 address of this machine
  --host NAME  accept this name from a proxy you run yourself, such as "tailscale serve" (https)
  --qr         show a QR code even when only this machine can open the link`;

const args = process.argv.slice(2);

function option(name: string) {
  const at = args.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const [, value] = args.splice(at, 2);
  if (value === undefined || value.startsWith("--")) throw new Error(`--${name} needs a value`);
  return value;
}
function flag(name: string) {
  const at = args.indexOf(`--${name}`);
  if (at >= 0) args.splice(at, 1);
  return at >= 0;
}

async function main() {
  if (flag("help")) return console.log(USAGE);
  const workspace = option("workspace") ?? process.cwd();
  const port = Number(option("port") ?? API_PORT);
  const provider = option("provider");
  const model = option("model");
  const lang = option("lang") === "pt" ? "pt" : "en";
  const lan = option("lan");
  const host = option("host");
  const withQr = flag("qr");
  if (args.length || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(USAGE);
  const tr = (en: string, pt: string) => (lang === "pt" ? pt : en);
  if (lan && (!privateAddress(lan) || lan === "127.0.0.1")) throw new Error(tr(`--lan takes a private or Tailscale IPv4 address of this machine, not ${lan}`, `--lan recebe um IPv4 privado ou do Tailscale desta máquina, não ${lan}`));

  const pair = pairing();
  const api = await startApi({
    workspace, port, provider, model, lang,
    hosts: [...(lan ? [`${lan}:${port}`] : []), ...(host ? [host] : [])],
    route: pair.route,
    auth: pair.auth,
  });
  let unexpose = () => {};
  if (lan) {
    try {
      unexpose = await expose(lan, port);
    } catch (e) {
      api.close();
      throw e;
    }
  }
  const stop = () => {
    unexpose();
    api.close();
    process.exit(0);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) process.on(signal, stop);

  const base = host ? `https://${host}` : lan ? `http://${lan}:${port}` : api.url;
  if (lan) {
    console.log(tr(
      `\n!! WARNING: ${lan}:${port} is open to every device on that network. This is plain HTTP: on a shared\n!! network others can read the pairing code, the token and the chats. Use only a network you trust\n!! or a Tailscale address (encrypted). Whoever pairs can run prompts and approve commands here.\n!! No firewall rule was changed; if your system asks, allow private networks only, or deny.`,
      `\n!! ATENÇÃO: ${lan}:${port} fica aberto a todo aparelho dessa rede. É HTTP sem criptografia: numa rede\n!! compartilhada outros podem ler o código, o token e as conversas. Use só numa rede confiável ou num\n!! endereço do Tailscale (criptografado). Quem parear pode mandar prompts e aprovar comandos aqui.\n!! Nenhuma regra de firewall foi mudada; se o sistema perguntar, permita só redes privadas, ou negue.`,
    ));
  }
  const show = () => {
    const code = pair.issue();
    const link = `${base}/#pair=${code}`;
    if (lan || host || withQr) console.log(`\n${qrTerminal(link)}`);
    console.log(tr(
      `\nOpen ${link}\nPairing code: ${code} (works once, for 10 minutes). Enter: new code. Ctrl+C: stop.`,
      `\nAbra ${link}\nCódigo de pareamento: ${code} (vale uma vez, por 10 minutos). Enter: novo código. Ctrl+C: parar.`,
    ));
  };
  show();
  createInterface({ input: process.stdin }).on("line", show);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exitCode = 1;
});
