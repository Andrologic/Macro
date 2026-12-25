# Services MCP du serveur personnel dans Desktop

Desktop connecte, renouvelle et révoque les services MCP HTTP d’un serveur
personnel. Les demandes passent uniquement par le canal scellé vers l’instance.
Les réglages Macro Connect affichent les connexions de l’instance associée.

| Fichier | Rôle |
| --- | --- |
| [`serverMcp.ts`](../../src/services/macroPilot/serverMcp.ts) | Lecture, ajout, renouvellement, révocation et réponses perdues. |
| [`serverMcpDeclarations.ts`](../../src/services/macroPilot/serverMcpDeclarations.ts) | Déclarations tirées d’une version locale et choix des connexions d’une publication. |
| [`ServerMcpSection.tsx`](../../src/components/settings/views/ServerMcpSection.tsx) | Écran et `ServerMcpContext`. |

L’accès exige un espace personnel, la capacité `macro-server-connections-1` et le
droit `connections.manage`. Sans eux, aucune demande ne part.

## Ce que l’utilisateur saisit

Il choisit un système local et l’un de ses services. La dernière version enregistrée
fournit l’origine, le nom du service, l’adresse, le nom du secret et les outils nommés
par les agents et les étapes accessibles. L’en-tête vient du lancement local ou de sa suggestion. Il reste à :

- vérifier l’en-tête ;
- confirmer que les outils ne font que lire ;
- saisir le secret.

Un service inutilisable sur le serveur affiche la correction à faire : adresse non
publique, plusieurs secrets, motif d’outil ou usage indéterminé. Un service [sans
clé](mcp.md#service-sans-clé) n’affiche ni en-tête ni champ de secret.

Reconnecter un service déjà connu garde son identifiant et les outils déjà autorisés,
dont une version en service peut dépendre.

### Autoriser un compte

Pour un service qui le propose, choisir **Mon compte sur ce service** au lieu de saisir un
secret. Macro ouvre la page du service dans le navigateur. Desktop ne transmet que la réponse
du navigateur au serveur, qui [obtient et garde les jetons](mcp.md#compte-de-lutilisateur).
[`mcp_account.rs`](../../src-tauri/src/commands/mcp_account.rs) écoute sur `127.0.0.1`, à une
adresse aléatoire utilisable une fois. L’attente peut être annulée. Pour renouveler
l’autorisation, recommencer le même parcours.

## Résultat incertain

- Une réponse perdue déclenche au plus deux nouveaux envois de la même opération,
  avec le même `operation_id`. Le secret ne vit que pendant cet appel.
- Sans réponse, seul l’identifiant reste en mémoire. Une nouvelle saisie identique
  le réutilise. Le serveur garde alors le premier secret reçu : il faut ressaisir le même.
- Une réponse d’échec termine l’opération. L’essai suivant reçoit un autre identifiant.
- Après chaque modification, la liste est relue. `stale_revision` n’est jamais
  corrigé automatiquement.
- Une modification visible sans reçu est signalée comme telle, car elle peut venir
  d’un autre appareil.

Le secret ne figure ni dans l’état, ni dans une notification, ni dans une erreur.
Le champ est vidé avant l’envoi. JavaScript ne permet pas d’effacer la mémoire
de façon certaine.

## Raccord

La session crée un service par instance personnelle et le retire à la fermeture.
Le service lit les déclarations de la version sélectionnée dans la bibliothèque
locale. Avant de préparer un plan, Desktop relit les connexions du serveur et
renseigne `configuration.connections` avec la seule connexion active correspondant
à chaque déclaration. En cas d’ambiguïté, le serveur signale la connexion manquante.

## Limites

- Une connexion ne peut pas être supprimée, seulement révoquée. Changer d’en-tête en
  crée une autre. Le choix de publication ne retient que la connexion active, et
  reste vide s’il y en a plusieurs.
- Modifier les outils ou le protocole demande de ressaisir le secret, car le contrat
  n’a pas d’opération pour la seule déclaration.
- L’identifiant d’une opération sans réponse est perdu à la fermeture de Desktop. La
  génération attendue empêche alors une double application.
- Une connexion enregistrée ne prouve pas que le service répond ou accepte le secret.
- Plusieurs secrets et un service HTTP du réseau local ne sont pas pris en charge.
- L’attente du navigateur est limitée à dix minutes et disparaît à la fermeture de Desktop.
  Le mode navigateur (`tauri:dev:browser`) n’a pas été essayé avec ce parcours.

## Vérification

```bash
bun test src/services/macroPilot/serverMcp.test.ts src/services/macroPilot/serverMcpDeclarations.test.ts src/components/settings/views/ServerMcpSection.test.tsx
```

Ces essais utilisent une instance synthétique. La recette système
`dev/macro-server/system-test/service.sh` vérifie séparément l’ajout et la
lecture de la connexion auprès du service installé, par le canal scellé.
