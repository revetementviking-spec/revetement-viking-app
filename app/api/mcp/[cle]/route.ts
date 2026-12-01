// Connecteur comptable (MCP, lecture seule) pour Claude — tenue de livres dans QuickBooks.
//
// Claude lit les rapports de dépenses de l'app pour les jumeler aux transactions de carte
// dans QBO. AUCUNE écriture dans l'app : seulement des SELECT (envoyer_recu pousse un
// reçu vers QuickBooks, *.intuit.com seulement).
//
// Sécurité : la clé secrète est dans le CHEMIN (/api/mcp/<cle>), comparée en temps constant
// à COMPTA_MCP_CLE. Sans cette variable, la route répond 404 (fail-closed), comme les crons
// sans CRON_SECRET. Le proxy laisse passer /api/mcp/* sans cookie : c'est CETTE route qui
// vérifie la clé.
//
// Protocole : MCP « Streamable HTTP » sans état — JSON-RPC 2.0 en POST, réponse JSON.
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { comparaisonConstante } from "@/lib/session";

export const dynamic = "force-dynamic";

const NOM_SERVEUR = "revetement-viking-compta";
const VERSION_PROTOCOLE = "2025-06-18";

function cleValide(cle: string): boolean {
  const attendue = process.env.COMPTA_MCP_CLE || "";
  // Clé trop courte = mal configurée : on refuse plutôt que d'ouvrir l'app.
  if (attendue.length < 24) return false;
  return comparaisonConstante(cle, attendue);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const OUTILS = [
  {
    name: "lister_depenses",
    description:
      "Rapports de dépenses saisis par les employés dans l'app Revêtement Viking, entre deux dates (date du reçu, incluses). " +
      "Chaque ligne : id, date, montant (taxes incluses, négatif = crédit/retour), fournisseur, categorie, description, " +
      "projet (id, numéro, nom, client), ajoute_par (employé qui l'a saisie), detaxe, a_recu (reçu joint), date_saisie.",
    inputSchema: {
      type: "object",
      properties: {
        date_debut: { type: "string", description: "AAAA-MM-JJ, incluse" },
        date_fin: { type: "string", description: "AAAA-MM-JJ, incluse" },
        employe: { type: "string", description: "Filtre optionnel sur ajoute_par (contient, sans casse)" },
      },
      required: ["date_debut", "date_fin"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "obtenir_recu",
    description: "Le reçu (image ou PDF) joint à une dépense, par son id. Sert à le joindre à la transaction dans QuickBooks.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "integer", description: "id de la dépense" } },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "envoyer_recu",
    description:
      "Envoie le reçu d'une dépense directement à une adresse de téléversement QuickBooks (put_url de " +
      "attachments_begin_upload), de serveur à serveur : les octets ne passent pas par la conversation. " +
      "N'accepte que les adresses https en *.intuit.com. Ne modifie rien dans l'app.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer", description: "id de la dépense" },
        put_url: { type: "string", description: "put_url reçu de QuickBooks (https, *.intuit.com)" },
        put_headers: { type: "object", additionalProperties: { type: "string" }, description: "En-têtes à joindre au PUT, s'il y en a" },
      },
      required: ["id", "put_url"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "lister_projets",
    description: "Chantiers (id, numéro, nom, adresse, statut, client) pour faire le lien avec les clients/projets de QuickBooks.",
    inputSchema: {
      type: "object",
      properties: { statut: { type: "string", description: "Optionnel : filtre exact sur le statut" } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "lister_categories",
    description: "Catégories de dépense de l'app (actives et inactives).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
];

function texteResultat(donnees: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(donnees) }] };
}
function erreurOutil(message: string) {
  return { content: [{ type: "text", text: message }], isError: true };
}

async function appelerOutil(nom: string, args: any) {
  const c = db();
  args = args || {};
  switch (nom) {
    case "lister_depenses": {
      if (!DATE_RE.test(String(args.date_debut || "")) || !DATE_RE.test(String(args.date_fin || ""))) {
        return erreurOutil("date_debut et date_fin requis, format AAAA-MM-JJ");
      }
      const sqlArgs: any[] = [args.date_debut, args.date_fin];
      let filtre = "";
      if (args.employe) { filtre = " AND LOWER(COALESCE(d.ajoute_par, '')) LIKE ?"; sqlArgs.push(`%${String(args.employe).toLowerCase()}%`); }
      const r = await c.execute({
        sql: `SELECT d.id, d.date, d.montant, d.fournisseur, d.categorie, d.description, d.detaxe,
                     d.ajoute_par, d.date_saisie, (d.recu_data IS NOT NULL) AS a_recu, d.recu_type,
                     d.projet_id, p.numero AS projet_numero, p.nom AS projet_nom, cl.nom AS client_nom
              FROM depenses_projet d
              LEFT JOIN projets p ON p.id = d.projet_id
              LEFT JOIN clients cl ON cl.id = p.client_id
              WHERE d.date >= ? AND d.date <= ?${filtre}
              ORDER BY d.date ASC, d.id ASC
              LIMIT 2000`,
        args: sqlArgs,
      });
      const lignes = r.rows.map((x: any) => ({ ...x, a_recu: !!Number(x.a_recu), detaxe: !!Number(x.detaxe) }));
      const total = lignes.reduce((s: number, x: any) => s + Number(x.montant || 0), 0);
      return texteResultat({ nombre: lignes.length, total: Math.round(total * 100) / 100, depenses: lignes });
    }
    case "obtenir_recu": {
      const id = Number(args.id);
      if (!Number.isInteger(id) || id <= 0) return erreurOutil("id invalide");
      const r = await c.execute({ sql: "SELECT recu_data, recu_type FROM depenses_projet WHERE id = ?", args: [id] });
      const row: any = r.rows[0];
      if (!row) return erreurOutil("dépense introuvable");
      if (!row.recu_data) return erreurOutil("aucun reçu joint à cette dépense");
      const m = String(row.recu_data).match(/^data:([^;]+);base64,(.+)$/);
      if (!m) return erreurOutil("reçu illisible");
      const mime = m[1] || String(row.recu_type || "application/octet-stream");
      if (mime.startsWith("image/")) {
        return { content: [{ type: "image", data: m[2], mimeType: mime }] };
      }
      return {
        content: [{
          type: "resource",
          resource: { uri: `viking://depenses/${id}/recu`, mimeType: mime, blob: m[2] },
        }],
      };
    }
    case "envoyer_recu": {
      const id = Number(args.id);
      if (!Number.isInteger(id) || id <= 0) return erreurOutil("id invalide");
      let cible: URL;
      try { cible = new URL(String(args.put_url || "")); } catch { return erreurOutil("put_url invalide"); }
      if (cible.protocol !== "https:" || !(cible.hostname === "intuit.com" || cible.hostname.endsWith(".intuit.com"))) {
        return erreurOutil("put_url refusé : seules les adresses https en *.intuit.com sont permises");
      }
      const r = await c.execute({ sql: "SELECT recu_data, recu_type FROM depenses_projet WHERE id = ?", args: [id] });
      const row: any = r.rows[0];
      if (!row) return erreurOutil("dépense introuvable");
      if (!row.recu_data) return erreurOutil("aucun reçu joint à cette dépense");
      const m = String(row.recu_data).match(/^data:([^;]+);base64,(.+)$/);
      if (!m) return erreurOutil("reçu illisible");
      const mime = m[1] || String(row.recu_type || "application/octet-stream");
      const octets = Buffer.from(m[2], "base64");
      const entetes: Record<string, string> = { "content-type": mime };
      if (args.put_headers && typeof args.put_headers === "object") {
        for (const [k, v] of Object.entries(args.put_headers)) entetes[String(k)] = String(v);
      }
      const rep = await fetch(cible.toString(), { method: "PUT", headers: entetes, body: new Uint8Array(octets), redirect: "manual" });
      if (rep.status < 200 || rep.status >= 300) {
        return erreurOutil(`téléversement refusé par QuickBooks (HTTP ${rep.status})`);
      }
      return texteResultat({ ok: true, id, content_type: mime, octets: octets.length, statut_http: rep.status });
    }
    case "lister_projets": {
      const sqlArgs: any[] = [];
      let where = "";
      if (args.statut) { where = " WHERE p.statut = ?"; sqlArgs.push(String(args.statut)); }
      const r = await c.execute({
        sql: `SELECT p.id, p.numero, p.nom, p.adresse_chantier, p.statut, p.date_creation, cl.nom AS client_nom
              FROM projets p LEFT JOIN clients cl ON cl.id = p.client_id${where}
              ORDER BY p.date_creation DESC`,
        args: sqlArgs,
      });
      return texteResultat({ nombre: r.rows.length, projets: r.rows });
    }
    case "lister_categories": {
      const r = await c.execute("SELECT id, nom, actif FROM categories_depense ORDER BY ordre, nom");
      return texteResultat(r.rows);
    }
    default:
      return null;
  }
}

function rpcResultat(id: any, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}
function rpcErreur(id: any, code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

async function traiter(msg: any): Promise<any | null> {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcErreur(msg?.id, -32600, "requête JSON-RPC invalide");
  }
  const estNotification = msg.id === undefined || msg.id === null;
  switch (msg.method) {
    case "initialize":
      return rpcResultat(msg.id, {
        protocolVersion: msg.params?.protocolVersion || VERSION_PROTOCOLE,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: NOM_SERVEUR, version: "1.0.0" },
        instructions:
          "Lecture seule des rapports de dépenses de Revêtement Viking, pour la tenue de livres dans QuickBooks.",
      });
    case "ping":
      return rpcResultat(msg.id, {});
    case "tools/list":
      return rpcResultat(msg.id, { tools: OUTILS });
    case "tools/call": {
      try {
        const res = await appelerOutil(String(msg.params?.name || ""), msg.params?.arguments);
        if (!res) return rpcErreur(msg.id, -32602, `outil inconnu : ${msg.params?.name}`);
        return rpcResultat(msg.id, res);
      } catch (e: any) {
        console.error("[/api/mcp tools/call]", e);
        return rpcResultat(msg.id, erreurOutil(`Erreur serveur : ${e?.message || "inconnue"}`));
      }
    }
    default:
      if (estNotification) return null; // notifications/initialized, etc.
      return rpcErreur(msg.id, -32601, `méthode non supportée : ${msg.method}`);
  }
}

type Ctx = { params: Promise<{ cle: string }> };

export async function POST(req: NextRequest, ctx: Ctx) {
  const { cle } = await ctx.params;
  if (!cleValide(cle)) return new NextResponse("Not found", { status: 404 });
  let corps: any;
  try { corps = await req.json(); } catch { return NextResponse.json(rpcErreur(null, -32700, "JSON invalide"), { status: 400 }); }
  if (Array.isArray(corps)) {
    const reponses = (await Promise.all(corps.map(traiter))).filter((r) => r !== null);
    if (!reponses.length) return new NextResponse(null, { status: 202 });
    return NextResponse.json(reponses);
  }
  const rep = await traiter(corps);
  if (rep === null) return new NextResponse(null, { status: 202 });
  return NextResponse.json(rep);
}

// Pas de flux SSE côté serveur (sans état) : la spécification permet de répondre 405.
export async function GET(_req: NextRequest, ctx: Ctx) {
  const { cle } = await ctx.params;
  if (!cleValide(cle)) return new NextResponse("Not found", { status: 404 });
  return new NextResponse("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
}

export async function DELETE(_req: NextRequest, ctx: Ctx) {
  const { cle } = await ctx.params;
  if (!cleValide(cle)) return new NextResponse("Not found", { status: 404 });
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}
