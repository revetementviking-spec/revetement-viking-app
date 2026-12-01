// Connecteur MCP de l'app Revêtement Viking pour Claude.
//
// 1) Outils comptables (SQL en lecture seule) : dépenses, reçus, projets, catégories, pour
//    la tenue de livres dans QuickBooks (envoyer_recu pousse un reçu vers *.intuit.com).
// 2) Outils « app » : ils appellent les routes /api de l'app elle-même (aller-retour HTTP
//    signé avec une vraie session), donc TOUTES les validations de l'app s'appliquent
//    (chantier fermé, catégorie inconnue, doublons, journal d'audit…). Pas de suppression.
//    L'utilisateur au nom duquel on agit : argument `utilisateur` (Gabriel | Francis), sinon
//    COMPTA_MCP_UTILISATEUR, sinon Francis.
//
// Sécurité : la clé secrète est dans le CHEMIN (/api/mcp/<cle>), comparée en temps constant
// à COMPTA_MCP_CLE. Sans cette variable, la route répond 404 (fail-closed), comme les crons
// sans CRON_SECRET. Le proxy laisse passer /api/mcp/* sans cookie : c'est CETTE route qui
// vérifie la clé.
//
// Protocole : MCP « Streamable HTTP » sans état — JSON-RPC 2.0 en POST, réponse JSON.
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { comparaisonConstante, creerCookie, UTILISATEURS } from "@/lib/session";
import { publicOrigin } from "@/lib/origin";

export const dynamic = "force-dynamic";

const NOM_SERVEUR = "revetement-viking";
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


// ---------------------------------------------------------------------------------------
// Outils « app » : chaque outil = une route /api de l'app. `query` : paramètres d'URL ;
// `corps` : corps JSON. Les arguments de l'outil sont répartis selon `mode`.
type OutilApp = {
  name: string; description: string; methode: "GET" | "POST" | "PATCH";
  chemin: string; mode: "query" | "corps";
  props?: Record<string, any>; requis?: string[]; ecriture?: boolean; fixe?: Record<string, any>;
};
const S = (description: string) => ({ type: "string", description });
const N = (description: string) => ({ type: "number", description });
const I = (description: string) => ({ type: "integer", description });

const OUTILS_APP: OutilApp[] = [
  // ---- Lecture ----
  { name: "tableau_de_bord", description: "Tableau de bord de l'app : chantiers actifs, à facturer, relances, chiffres clés.", methode: "GET", chemin: "/api/dashboard", mode: "query" },
  { name: "rechercher", description: "Recherche globale dans l'app (clients, projets, soumissions, factures…).", methode: "GET", chemin: "/api/recherche", mode: "query", props: { q: S("Texte à chercher") }, requis: ["q"] },
  { name: "chercher_projets", description: "Liste des chantiers/projets (version légère). statut : ex. actif, complete, annule.", methode: "GET", chemin: "/api/projets", mode: "query", props: { statut: S("Filtre de statut (actif = en activité)"), a_facturer: S("« 1 » : seulement les projets complétés à facturer") }, fixe: { lite: "1" } },
  { name: "obtenir_projet", description: "Fiche complète d'un projet : client, budget, heures, dépenses, extras, factures, marges.", methode: "GET", chemin: "/api/projets/{id}/full", mode: "query", props: { id: I("id du projet") }, requis: ["id"] },
  { name: "chercher_clients", description: "Liste des clients et prospects (leads) avec leur étape de pipeline.", methode: "GET", chemin: "/api/clients", mode: "query" },
  { name: "obtenir_client", description: "Fiche d'un client/lead.", methode: "GET", chemin: "/api/clients", mode: "query", props: { id: I("id du client") }, requis: ["id"] },
  { name: "soumissions_du_client", description: "Soumissions d'un client.", methode: "GET", chemin: "/api/clients/{id}/soumissions", mode: "query", props: { id: I("id du client") }, requis: ["id"] },
  { name: "stats_pipeline", description: "Statistiques du pipeline de ventes par client/étape.", methode: "GET", chemin: "/api/clients/pipeline-stats", mode: "query" },
  { name: "chercher_soumissions", description: "Soumissions (estimations). Filtre par statut ou numéro ; stats=1 pour les statistiques.", methode: "GET", chemin: "/api/soumissions", mode: "query", props: { statut: S("Statut"), numero: S("Numéro exact (charge la soumission complète)"), stats: S("« 1 » : statistiques") } },
  { name: "relances", description: "Relances dues (clients/soumissions à rappeler).", methode: "GET", chemin: "/api/relances", mode: "query" },
  { name: "lister_interactions", description: "Historique des interactions (appels, courriels, visites) d'un client.", methode: "GET", chemin: "/api/interactions", mode: "query", props: { client_id: I("id du client") }, requis: ["client_id"] },
  { name: "lister_taches", description: "Tâches (statut : a_faire, en_cours, complete ; assigne_a : nom).", methode: "GET", chemin: "/api/taches", mode: "query", props: { statut: S("Statut"), assigne_a: S("Personne assignée") } },
  { name: "lister_taches_client", description: "Tâches rattachées à un client.", methode: "GET", chemin: "/api/client-taches", mode: "query", props: { client_id: I("id du client") }, requis: ["client_id"] },
  { name: "chercher_heures", description: "Heures travaillées saisies (par projet, employé, période).", methode: "GET", chemin: "/api/heures", mode: "query", props: { projet_id: I("id du projet"), employe: S("Nom de l'employé"), depuis: S("AAAA-MM-JJ"), jusqu_a: S("AAAA-MM-JJ"), limit: I("Nombre max") } },
  { name: "sommaire_heures", description: "Sommaire des heures par employé.", methode: "GET", chemin: "/api/heures-sommaire", mode: "query", props: { jours: I("Nombre de jours en arrière"), depuis: S("AAAA-MM-JJ") } },
  { name: "lister_employes", description: "Employés (taux horaire, statut). tous=1 pour inclure les inactifs.", methode: "GET", chemin: "/api/employes", mode: "query", props: { tous: S("« 1 » : inclure les inactifs") } },
  { name: "finances", description: "Sommaire financier : revenus, dépenses, profit, marge par projet.", methode: "GET", chemin: "/api/finances", mode: "query", props: { annee: S("Année, ex. 2026") } },
  { name: "lister_extras", description: "Extras (travaux supplémentaires) par projet ou statut.", methode: "GET", chemin: "/api/extras", mode: "query", props: { projet_id: I("id du projet"), statut: S("Statut") } },
  { name: "lister_factures", description: "Factures clients d'un projet (ou toutes).", methode: "GET", chemin: "/api/factures", mode: "query", props: { projet_id: I("id du projet") } },
  { name: "notes_rapides", description: "Notes rapides d'un projet ou d'un client.", methode: "GET", chemin: "/api/notes-rapides", mode: "query", props: { projet_id: I("id du projet"), client_id: I("id du client") } },
  { name: "lister_vehicules", description: "Véhicules de l'entreprise.", methode: "GET", chemin: "/api/vehicules", mode: "query" },
  { name: "brief_du_jour", description: "Briefing du jour de l'app (Jarvis) : priorités, chantiers, relances, alertes.", methode: "GET", chemin: "/api/jarvis/briefing", mode: "query" },
  { name: "mes_taches", description: "Tâches assignées à l'utilisateur au nom duquel on agit.", methode: "GET", chemin: "/api/mes-taches", mode: "query", props: { utilisateur: { type: "string", enum: [...UTILISATEURS], description: "Gabriel ou Francis (défaut : Francis)" } } },
  { name: "notifications", description: "Notifications récentes de l'app.", methode: "GET", chemin: "/api/notifications", mode: "query" },
  { name: "journal_audit", description: "Journal d'audit : qui a fait quoi dans l'app (filtrable par type ou par fiche).", methode: "GET", chemin: "/api/journal", mode: "query", props: { type: S("Type d'événement, ex. depense.ajoutee"), ref_type: S("Type de fiche, ex. depense, projet, client"), ref_id: S("id de la fiche"), limit: I("Nombre max") } },
  { name: "lister_contrats", description: "Contrats (statut, client, montant).", methode: "GET", chemin: "/api/contrats", mode: "query", props: { statut: S("Statut"), id: I("id d'un contrat") } },
  { name: "contrats_pipeline", description: "Contrats envoyés pour signature électronique (pipeline), par client.", methode: "GET", chemin: "/api/contrats-pipeline", mode: "query", props: { client_id: I("id du client"), id: I("id du contrat") } },
  { name: "materiaux_soumission", description: "Liste des matériaux calculés pour une soumission (commande).", methode: "GET", chemin: "/api/soumissions/materiaux", mode: "query", props: { numero: S("Numéro de la soumission") }, requis: ["numero"] },
  { name: "catalogue", description: "Catalogue de produits et prix fournisseurs.", methode: "GET", chemin: "/api/catalogue", mode: "query", props: { q: S("Recherche"), fournisseur: S("Fournisseur"), type: S("Type de produit") } },
  { name: "inventaire", description: "Inventaire (matériel en stock, emplacement).", methode: "GET", chemin: "/api/inventaire", mode: "query", props: { emplacement: S("Emplacement") } },
  { name: "lister_assurances", description: "Assurances de l'entreprise (polices, échéances).", methode: "GET", chemin: "/api/assurances", mode: "query" },
  { name: "lister_paies", description: "Périodes de paie (par employé).", methode: "GET", chemin: "/api/paies", mode: "query", props: { employe: S("Nom de l'employé"), limit: I("Nombre max") } },
  { name: "fichiers_projet", description: "Fichiers d'un projet (plans, factures, contrats) — liste seulement.", methode: "GET", chemin: "/api/projet-fichiers", mode: "query", props: { projet_id: I("id du projet") }, requis: ["projet_id"] },
  { name: "doublons_suspects", description: "Dépenses ou factures soupçonnées d'être en double.", methode: "GET", chemin: "/api/doublons", mode: "query" },
  // ---- Écriture (jamais de suppression) ----
  { name: "ajouter_depense", ecriture: true, description: "Ajoute une dépense dans l'app (mêmes validations que l'écran : catégorie de la liste, pas de date future, chantier ouvert).", methode: "POST", chemin: "/api/depenses", mode: "corps", props: { date: S("AAAA-MM-JJ du reçu"), montant: N("Montant TTC (négatif = crédit)"), fournisseur: S("Fournisseur"), categorie: S("Catégorie de l'app (voir lister_categories)"), projet_id: I("id du projet (vide = dépense générale)"), description: S("Description") }, requis: ["date", "montant"] },
  { name: "modifier_depense", ecriture: true, description: "Corrige une dépense existante (seuls les champs passés changent).", methode: "PATCH", chemin: "/api/depenses", mode: "corps", props: { id: I("id de la dépense"), date: S("AAAA-MM-JJ"), montant: N("Montant TTC"), fournisseur: S("Fournisseur"), categorie: S("Catégorie"), projet_id: I("id du projet"), description: S("Description") }, requis: ["id"] },
  { name: "creer_lead", ecriture: true, description: "Crée un lead (client au statut prospect, début du pipeline).", methode: "POST", chemin: "/api/clients", mode: "corps", props: { nom: S("Nom du client"), telephone: S("Téléphone"), courriel: S("Courriel"), adresse: S("Adresse"), source: S("Source (site web, référence…)"), notes: S("Notes") }, requis: ["nom"], fixe: { statut: "prospect", pipeline_stage: "info_1" } },
  { name: "modifier_client", ecriture: true, description: "Met à jour un client/lead (coordonnées, statut, étape du pipeline, notes).", methode: "PATCH", chemin: "/api/clients", mode: "corps", props: { id: I("id du client"), nom: S("Nom"), telephone: S("Téléphone"), courriel: S("Courriel"), adresse: S("Adresse"), statut: S("Statut"), pipeline_stage: S("Étape du pipeline"), notes: S("Notes"), source: S("Source") }, requis: ["id"] },
  { name: "ajouter_interaction", ecriture: true, description: "Ajoute une interaction à un client (appel, courriel, visite, relance).", methode: "POST", chemin: "/api/interactions", mode: "corps", props: { client_id: I("id du client"), type: S("Type : appel, courriel, visite, texto, rencontre…"), date: S("AAAA-MM-JJ"), sujet: S("Sujet"), note: S("Note") }, requis: ["client_id", "type", "date"] },
  { name: "changer_statut_soumission", ecriture: true, description: "Change le statut d'une soumission (ex. envoyee, acceptee, refusee) ou enregistre les heures réelles.", methode: "PATCH", chemin: "/api/soumissions", mode: "corps", props: { numero: S("Numéro de la soumission"), statut: S("Nouveau statut"), heuresReelles: N("Heures réelles du chantier") }, requis: ["numero"] },
  { name: "dupliquer_soumission", ecriture: true, description: "Duplique une soumission existante (nouvelle version à modifier dans l'app).", methode: "POST", chemin: "/api/soumissions/dupliquer", mode: "corps", props: { numero: S("Numéro de la soumission à dupliquer") }, requis: ["numero"] },
  { name: "creer_projet", ecriture: true, description: "Crée un chantier/projet. Soit client_id, soit client_nom (fiche créée au besoin). Ou fromSoumission = numéro de soumission acceptée.", methode: "POST", chemin: "/api/projets", mode: "corps", props: { nom: S("Nom du projet"), client_id: I("id du client"), client_nom: S("Nom du client"), client_telephone: S("Téléphone"), client_courriel: S("Courriel"), adresse_chantier: S("Adresse du chantier"), description: S("Description"), statut: S("Statut initial"), fromSoumission: S("Numéro de soumission à convertir") } },
  { name: "modifier_projet", ecriture: true, description: "Met à jour un projet (nom, adresse, statut, description, date de fin).", methode: "PATCH", chemin: "/api/projets", mode: "corps", props: { id: I("id du projet"), nom: S("Nom"), adresse_chantier: S("Adresse"), statut: S("Statut"), description: S("Description"), date_fin_reelle: S("AAAA-MM-JJ") }, requis: ["id"] },
  { name: "creer_tache", ecriture: true, description: "Crée une tâche (rattachée ou non à un client/projet).", methode: "POST", chemin: "/api/taches", mode: "corps", props: { titre: S("Titre"), description: S("Description"), client_id: I("id du client"), projet_id: I("id du projet"), date_due: S("AAAA-MM-JJ"), priorite: I("1 (haute) à 5"), assigne_a: S("Personne assignée"), recurrence: S("Récurrence") }, requis: ["titre"] },
  { name: "modifier_tache", ecriture: true, description: "Met à jour une tâche (statut complete pour la terminer).", methode: "PATCH", chemin: "/api/taches", mode: "corps", props: { id: I("id de la tâche"), titre: S("Titre"), description: S("Description"), date_due: S("AAAA-MM-JJ"), priorite: I("Priorité"), statut: S("a_faire, en_cours, complete"), assigne_a: S("Personne assignée"), date_completion: S("AAAA-MM-JJ") }, requis: ["id"] },
  { name: "creer_tache_client", ecriture: true, description: "Ajoute une tâche à la fiche d'un client.", methode: "POST", chemin: "/api/client-taches", mode: "corps", props: { client_id: I("id du client"), titre: S("Titre"), assignee: S("Personne assignée"), date_echeance: S("AAAA-MM-JJ") }, requis: ["client_id", "titre"] },
  { name: "ajouter_heures", ecriture: true, description: "Saisit des heures travaillées sur un projet (mêmes contrôles que l'écran Heures).", methode: "POST", chemin: "/api/heures", mode: "corps", props: { date: S("AAAA-MM-JJ"), employe: S("Nom de l'employé"), heures: N("Nombre d'heures"), projet_id: I("id du projet"), description: S("Description") }, requis: ["date", "employe", "heures", "projet_id"] },
  { name: "modifier_heures", ecriture: true, description: "Corrige une entrée d'heures.", methode: "PATCH", chemin: "/api/heures", mode: "corps", props: { id: I("id de l'entrée"), date: S("AAAA-MM-JJ"), employe: S("Employé"), heures: N("Heures"), projet_id: I("id du projet"), description: S("Description") }, requis: ["id"] },
  { name: "ajouter_note", ecriture: true, description: "Ajoute une note rapide à un projet ou un client.", methode: "POST", chemin: "/api/notes-rapides", mode: "corps", props: { texte: S("Texte de la note"), projet_id: I("id du projet"), client_id: I("id du client") }, requis: ["texte"] },
  { name: "ajouter_extra", ecriture: true, description: "Ajoute un extra (travail supplémentaire à facturer) à un projet.", methode: "POST", chemin: "/api/extras", mode: "corps", props: { projet_id: I("id du projet"), description: S("Description"), montant: N("Montant"), heures: N("Heures"), nature: S("Nature de l'extra"), date: S("AAAA-MM-JJ") }, requis: ["projet_id", "description"] },
  { name: "modifier_statut_extra", ecriture: true, description: "Change le statut d'un extra (ex. approuvé, facturé).", methode: "PATCH", chemin: "/api/extras", mode: "corps", props: { id: I("id de l'extra"), statut: S("Nouveau statut") }, requis: ["id", "statut"] },
  { name: "ajouter_facture", ecriture: true, description: "Enregistre une facture client sur un projet (numéro auto si absent).", methode: "POST", chemin: "/api/factures", mode: "corps", props: { projet_id: I("id du projet"), numero: S("Numéro de facture"), date: S("AAAA-MM-JJ"), montant: N("Montant TTC"), description: S("Description"), date_echeance: S("AAAA-MM-JJ"), payee: { type: "boolean", description: "Déjà payée" }, date_paiement: S("AAAA-MM-JJ") }, requis: ["projet_id", "date", "montant"] },
  { name: "marquer_facture_payee", ecriture: true, description: "Marque une facture client comme payée.", methode: "PATCH", chemin: "/api/factures", mode: "corps", props: { id: I("id de la facture"), date_paiement: S("AAAA-MM-JJ (défaut : aujourd'hui)") }, requis: ["id"], fixe: { action: "marquer_payee" } },
];

function schemaApp(o: OutilApp) {
  const properties: Record<string, any> = { ...(o.props || {}) };
  if (o.ecriture) properties.utilisateur = { type: "string", enum: [...UTILISATEURS], description: "Au nom de qui (défaut : COMPTA_MCP_UTILISATEUR ou Francis)" };
  return {
    name: o.name,
    description: o.description + (o.ecriture ? " ÉCRIT dans l'app : demande l'accord de l'utilisateur avant." : ""),
    inputSchema: { type: "object", properties, ...(o.requis?.length ? { required: o.requis } : {}), additionalProperties: false },
    annotations: o.ecriture ? { readOnlyHint: false, destructiveHint: false } : { readOnlyHint: true },
  };
}

const LIMITE_REPONSE = 80000;

async function appelerOutilApp(o: OutilApp, args: any, origine: string) {
  args = { ...(args || {}) };
  for (const r of o.requis || []) {
    if (args[r] === undefined || args[r] === null || args[r] === "") return erreurOutil(`argument requis : ${r}`);
  }
  const voulu = String(args.utilisateur || process.env.COMPTA_MCP_UTILISATEUR || "Francis");
  delete args.utilisateur;
  if (!(UTILISATEURS as readonly string[]).includes(voulu)) return erreurOutil(`utilisateur inconnu : ${voulu}`);
  const cookie = await creerCookie(voulu);
  if (!cookie) return erreurOutil(`impossible d'ouvrir une session pour ${voulu} (mot de passe non configuré)`);
  let chemin = o.chemin;
  if (chemin.includes("{id}")) {
    const id = Number(args.id);
    if (!Number.isInteger(id) || id <= 0) return erreurOutil("id invalide");
    chemin = chemin.replace("{id}", String(id));
    delete args.id;
  }
  const url = new URL(chemin, origine);
  let corps: string | undefined;
  if (o.mode === "query") {
    for (const [k, v] of Object.entries({ ...(o.fixe || {}), ...args })) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
  } else {
    corps = JSON.stringify({ ...args, ...(o.fixe || {}) });
  }
  const rep = await fetch(url, {
    method: o.methode,
    headers: { cookie: `xpress_auth=${cookie}`, "content-type": "application/json", accept: "application/json" },
    body: corps,
    cache: "no-store",
    redirect: "manual",
  });
  let texte = await rep.text();
  if (texte.length > LIMITE_REPONSE) texte = texte.slice(0, LIMITE_REPONSE) + `\n…[tronqué : ${texte.length} caractères au total — filtre davantage]`;
  if (!rep.ok) return erreurOutil(`L'app a répondu HTTP ${rep.status} : ${texte.slice(0, 2000)}`);
  return { content: [{ type: "text", text: texte }] };
}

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

async function traiter(msg: any, origine: string): Promise<any | null> {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcErreur(msg?.id, -32600, "requête JSON-RPC invalide");
  }
  const estNotification = msg.id === undefined || msg.id === null;
  switch (msg.method) {
    case "initialize":
      return rpcResultat(msg.id, {
        protocolVersion: msg.params?.protocolVersion || VERSION_PROTOCOLE,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: NOM_SERVEUR, version: "2.0.0" },
        instructions:
          "App Revêtement Viking : projets, clients et leads, soumissions, tâches, heures, dépenses et finances. Les outils qui écrivent dans l'app demandent l'accord de l'utilisateur avant. Aucune suppression possible.",
      });
    case "ping":
      return rpcResultat(msg.id, {});
    case "tools/list":
      return rpcResultat(msg.id, { tools: [...OUTILS, ...OUTILS_APP.map(schemaApp)] });
    case "tools/call": {
      try {
        const nom = String(msg.params?.name || "");
        const outilApp = OUTILS_APP.find((o) => o.name === nom);
        const res = outilApp
          ? await appelerOutilApp(outilApp, msg.params?.arguments, origine)
          : await appelerOutil(nom, msg.params?.arguments);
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
  const origine = publicOrigin(req);
  if (Array.isArray(corps)) {
    const reponses = (await Promise.all(corps.map((m: any) => traiter(m, origine)))).filter((r) => r !== null);
    if (!reponses.length) return new NextResponse(null, { status: 202 });
    return NextResponse.json(reponses);
  }
  const rep = await traiter(corps, origine);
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
