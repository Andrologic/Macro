# Contrat Connect de Macro Server · `macro-server-1`

Ce contrat définit les échanges entre Macro Desktop, Macro Connect et une
instance Macro Server. Desktop et le serveur personnel l’utilisent avec
le relais de recette. Son activation dans Macro Connect reste à valider.
Les protocoles v1 et v2 restent inchangés. Il couvre
l’association, les capacités, les droits, les mandats, la publication, la création
d’un horaire, la suspension d’un déploiement, le lancement manuel, l’arrêt d’une exécution, la réponse aux
questions et approbations, la lecture de l’inventaire et du détail d’une exécution, les fournisseurs
personnels et les reçus.
Le comportement attendu vient du [cahier des charges](../../../../docs/macro-server.md).

| Fichier | Usage |
| --- | --- |
| `schema-set.json`, `schema.json` | Formes fermées, JSON Schema 2020-12. Charger les ressources du registre, puis compiler `root` avec les formats activés. |
| `rules.mjs` | Règles portables sans API Node. Desktop fournit le schéma compilé et SHA-256. |
| `validate.mjs` | Validateur prêt à l’emploi pour Bun et Node. |
| `fixtures/valid`, `fixtures/invalid` | Messages synthétiques acceptés et refusés. |
| `fixtures/manifest.json` | Paires requête/réponse, code attendu de chaque refus et secret d’association factice. |
| `fixtures/scenarios.json` | Décisions qui dépendent d’un état. `check` nomme la fonction, `args` ses arguments et `expected` son résultat. |
| `fixtures/schedule` | Même organisation, pour les [horaires](#horaires). Un hôte rejoue ce lot quand il intègre `schedule.create`. |
| `fixtures/lifecycle` | Même organisation, pour [suspendre, réactiver ou effacer l’horaire](#suspension-et-retour-à-la-demande). |
| `fixtures/launch` | Même organisation, pour le [lancement manuel](#lancement-manuel) et `run.launch`. |
| `fixtures/connections` | Même organisation, pour les [connexions MCP](#connexions-mcp) et `connections.*`. |
| `fixtures/inventory` | Même organisation, pour l’[inventaire](#inventaire) et `inventory.read`. |
| `fixtures/details` | Même organisation, pour le [détail d’une exécution](#détail-dune-exécution) et `run.read`. |
| `fixtures/control` | Même organisation, pour l’[arrêt et les réponses](#arrêt-et-réponses). |
| `fixtures/providers` | Même organisation, pour les [fournisseurs personnels](#fournisseurs-personnels). |
| `fixtures/space-rights` | Même organisation, pour la preuve des [droits de l’espace](#droits-de-lespace). |

```sh
bun contracts/macro-pilot/v2/macro-server/test.mjs
```

Une forme valide ne prouve ni l’identité de l’acteur, ni ses droits, ni la
fraîcheur d’un message. Les fonctions qui reçoivent un contexte attendent un
état authentifié par l’appelant. Il ne doit jamais provenir du message.

## Identités

| Identité | Portée |
| --- | --- |
| `machine_id` et clé de signature | La machine Linux. Elle peut porter plusieurs espaces. |
| `space_id` | Un espace privé, rattaché à un seul compte. |
| `instance_id`, clés de signature et de chiffrement | L’instance Connect de cet espace. |

Un espace correspond à **une seule instance**, et inversement. Les identifiants
et les clés de la machine ne servent jamais à l’instance. Une machine a au plus
un espace personnel. `validateBindings` contrôle ces règles sur l’ensemble des
associations connues. Cette liste reste côté Connect ou administration et
n’est pas envoyée aux utilisateurs.

La liste des associations actives est limitée à un espace par compte et
par machine pour chaque relais. Les identifiants opaques des exemples
servent aux échanges simulés. Pour un serveur réel, vérifier le lien avec
les [identités locales](../../../../docs/macro-server/spaces.md#identités)
avant tout accès. Aucun identifiant reçu ne devient directement un chemin.

L’origine du relais complète ces identités dans les clés de stockage du client.
Elle vient de sa configuration, pas d’un message.

## Deux niveaux de confidentialité

| Niveau | Opérations |
| --- | --- |
| Connect, lisible par le relais | `association.*`, `rights.publish`, `mandate.revoke`, `mandate.sync`, `mandate.validate` et lecture du reçu de `mandate.revoke` |
| Instance, scellé de bout en bout | `capabilities.read`, `rights.read`, `rights.set`, `publication.*`, `schedule.create`, `schedule.clear`, `deployment.*`, `run.launch`, `run.stop`, `question.answer`, `approval.resolve`, `inventory.read`, `run.read`, `providers.*`, `connections.*`, `mandate.read` et lecture des autres reçus |

Les messages du premier niveau ne contiennent que des identifiants, des clés
publiques, des empreintes, des dates et le nom de la machine. Les autres
voyagent dans une enveloppe `sealed` qui n’expose que le routage.

La suite est HPKE ([RFC 9180](https://www.rfc-editor.org/rfc/rfc9180)) en mode
Auth avec X25519, HKDF-SHA256 et ChaCha20-Poly1305. Chaque message utilise une
nouvelle encapsulation, `info` vaut `macro-server-1/sealed` en UTF-8 et les
données associées viennent de `sealedAssociatedData`. Après ouverture,
`validateOpened` compare le contenu à l’enveloppe et aux clés confirmées.
Le relais ne peut donc ni lire une archive ni changer l’opération annoncée.

## Association

1. L’installation crée la machine, l’espace et leurs clés. Elle enregistre une
   offre de 15 minutes au plus auprès de Connect. Le lien contient l’adresse du
   relais, `association_id`, `offer_sha256` et un secret aléatoire de 256 bits.
   Le secret et l’empreinte restent dans le fragment de l’URL.
2. Desktop lit l’offre avec `association.read`. Il compare son empreinte à celle
   du lien, puis affiche la machine à confirmer.
3. `association.confirm` transmet la clé publique de l’appareil et un
   HMAC-SHA256 calculé avec le secret sur `associationTranscript`. Le compte
   est inclus dans ce calcul. Le serveur vérifie la preuve avant que Connect
   crée l’instance. Le secret ne figure dans aucun message ni journal.
4. Le reçu contient l’association et les droits de l’appareil. Desktop le
   compare à l’offre avec `validateAssociation`.

L’offre est à usage unique. Après une réponse perdue, renvoyer la même
confirmation retrouve la même instance. Pour relire un reçu après expiration,
fournir à `validateAssociation` la réponse authentifiée `appliedResponse`.
La demande doit avoir été enregistrée pendant la validité de l’offre.
La relecture ne crée aucun droit et ne dispense pas de contrôler les droits actuels. Cette opération n’a pas de lecture de
reçu séparée, car `instance_id` n’est pas encore connu.

## Capacités et droits

`capabilities.read` donne les fonctions distantes de l’instance et l’état des
[capacités des agents](../../../../docs/macro-server.md#capacités-des-agents),
valables cinq minutes au plus. L’absence d’une fonction masque l’action.
Une annonce n’accorde aucun droit et la cible vérifie de nouveau à chaque effet.

| Opération | Droit exigé |
| --- | --- |
| `capabilities.read` | `server.read` |
| `publication.begin`, `chunk`, `status`, `prepare`, `abort` | `deployments.publish` |
| `publication.confirm` | `deployments.activate` |
| `mandate.read` | `deployments.read` |
| `mandate.revoke` | `mandates.revoke` |
| `connections.read`, `authorize`, `add`, `renew`, `revoke` | `connections.manage` |
| `schedule.create`, `schedule.clear` | `schedules.manage` |
| `deployment.suspend`, `deployment.resume` | `deployments.activate` |
| `run.launch` | `runs.launch` |
| `run.stop` | `runs.stop` |
| `question.answer` | `decisions.respond` |
| `approval.resolve` | `tools.approve` |
| `inventory.read` | `server.read`, puis un droit par [section](#inventaire) |
| `run.read` | `runs.read` |
| `providers.read`, `configure`, `renew`, `revoke` | `providers.manage` |
| `rights.set` | `devices.manage` |
| `operation.read` | Celui de l’opération d’origine |
| `rights.read` | Une session associée |
| `rights.publish`, `mandate.sync`, `mandate.validate` | L’identité de l’instance, jamais un appareil |

Les droits portent sur un appareil et une instance. Aucun n’en implique un
autre. `rights_generation` doit égaler la génération courante. `rights.set`
ne peut accorder que des droits détenus par l’acteur. Une liste vide révoque
l’appareil. L’instance transmet ensuite l’état à Connect avec `rights.publish`,
pour les contrôles faits par le relais. Connect refuse toute génération
antérieure à celle qu’il connaît. Une référence d’un autre compte donne
`not_found`, sans confirmer son existence.

Le droit `invitations.manage` est nommé pour séparer
les pouvoirs dès l’association. Ses opérations restent à définir.

### Droits du poste publiés auprès de Connect

Quand le relais annonce `macro-server-device-rights-1` dans `extensions`,
Desktop peut relire les derniers droits publiés pour sa propre session,
même après un refus de livraison. Cette extension facultative du relais
reste indépendante des capacités de l’instance. Les anciennes versions
continuent à utiliser la lecture scellée `rights.read`.

Avec le jeton de la session, envoyer `POST /pilot/v2/macro-server/device/rights`.
Le corps contient uniquement `contract` (`macro-server-1`), `extension`
(`macro-server-device-rights-1`), `request_id` et `instance_id`. Le relais
déduit le compte, la session et l’appareil de l’authentification. Sa réponse
reprend ces quatre champs et ajoute `rights`, de même forme que le résultat
de `rights.read`. `validateDeviceRights` vérifie la correspondance avec la
requête et les trois identifiants de la session courante. Une publication
`revoked` reste lisible par ce poste tant que sa session est valide.

Une instance inconnue, inactive, d’un autre compte ou sans publication pour
ce poste donne la même réponse `404`. Une erreur de transport, une absence de
publication ou une génération antérieure à celle déjà connue ne prouve aucun
retrait. Un `401` demande de vérifier la session auprès de `/me`.

Le relais peut expliquer une restriction ou un retrait. Seule l’instance
peut confirmer une autorisation, le résultat d’une commande ou son reçu.
Cette lecture ne déclenche aucun nouvel envoi de la commande initiale.

## Publication

1. `publication.begin` déclare l’origine, l’installation à créer ou à mettre à
   jour, puis les tailles et empreintes de l’archive et de `macro-settings.json`.
   Limites : 512 Mio pour l’archive, comme l’import local, et 1 Mio pour les réglages.
2. `publication.chunk` envoie au plus 96 Kio, un segment à la fois par fichier.
   La cible enregistre ensemble les octets et le curseur avant de répondre.
   Le dernier segment peut être renvoyé sans effet. `publication.status`
   donne la position de reprise. L’état `complete` exige la vérification des
   empreintes des deux fichiers entiers.
3. `publication.prepare` transmet la configuration séparément et renvoie un
   plan ou des blocages nommant le composant et la capacité. Un secret n’y
   figure jamais. Seuls la référence de connexion et le nom du secret apparaissent.
4. `publication.confirm` cite l’empreinte du plan, la révision attendue et
   chaque accord requis pour un script ou le réseau local.
   `inspectConfirmation` refuse un plan modifié, expiré ou fondé sur une
   ancienne révision.

La confirmation active la version sans lancer de travail ni créer d’horaire.
Une mise à jour garde l’identité, l’horaire et la suspension. Dans un espace
invité, le plan utilise uniquement Macro AI et refuse les scripts et le réseau
local. La cible doit classer elle-même les destinations. Une adresse HTTPS du
réseau local exige aussi une permission `local_network`.

Dans un espace personnel, `models: []` décrit un flux dont les appels accessibles
ont été vérifiés et qui n’utilise aucun agent métier. L’inspection à la publication
et au lancement conserve les contrôles de fichiers, de commandes et de connexions.
Un besoin indéterminé ou un agent sans modèle résolu bloque la préparation.
Déployer les validateurs du client et du relais avant le serveur. Un ancien
validateur refuse ce nouveau plan avant confirmation. Un ancien serveur renvoie
`model_unavailable`. Les plans avec modèle gardent leur format et leur empreinte.

## Connexions MCP

Ces opérations gèrent les services MCP HTTPS d’un espace personnel. Elles exigent
`connections.manage` et la capacité `macro-server-connections-1`. Les règles des
[horaires](#horaires) sur les espaces invités et les clients antérieurs
s’appliquent. Seules l’autorisation et l’ajout d’un [compte](#compte-autorisé) appellent le service. Les autres ne vérifient pas que le secret est accepté.

| Opération | `body` | Résultat |
| --- | --- | --- |
| `connections.read` | vide | `connections`, chacune avec `connection_id`, `generation`, `state` et `declaration` |
| `connections.add` | `operation_id`, `connection_id`, `expected_generation`, `declaration`, `secret` | `operation_id`, `connection_id`, `generation` |
| `connections.authorize` | `connection_id`, `declaration`, `redirect_uri` | `connection_id`, `authorization_url`, `expires_at` |
| `connections.renew` | `operation_id`, `connection_id`, `expected_generation`, `secret` | Comme `add` |
| `connections.revoke` | `operation_id`, `connection_id`, `expected_generation` | Comme `add` |

`operation_id` contient au plus 120 caractères. `state` vaut `active`,
`reauth_required` ou `revoked`. `declaration` est `null` si un ajout s’est
interrompu après l’enregistrement du secret.

| Champ de `declaration` | Règle |
| --- | --- |
| `origin` | `<library_id>/<system_id>` de la publication qui utilise le service. |
| `server`, `secret_name` | Noms du service et de son seul secret dans la version. `secret_name` vaut `null` si elle n’en demande aucun. |
| `delivery` | `{kind: "bearer"}`, `{kind: "header", name}` ou `{kind: "none"}`. Avec `none`, et seulement là, `secret_name` et `secret` valent `null` et `renew` est refusé. `{kind: "account"}` désigne le [compte de la personne](#compte-autorisé). Les en-têtes du transport et du protocole sont refusés. |
| `destination` | Adresse HTTPS avec un nom public. Un appareil ne peut pas déclarer un réseau local. |
| `protocol` | `auto`, `legacy` ou `modern`. |
| `read_tools` | Noms exacts des outils que le propriétaire déclare en lecture. Une liste vide n’en autorise aucun. |

### Compte autorisé

Avec `delivery.kind = "account"`, `connections.authorize` prépare la page du service. Elle
n’enregistre rien et n’a donc ni génération ni reçu. Une nouvelle demande annule la page
précédente de cette connexion. Desktop ouvre `authorization_url`, puis envoie `connections.add`
avec la même déclaration. `secret` contient alors la partie de l’adresse de retour qui suit
« ? ». `redirect_uri` est toujours sur `127.0.0.1`.

`validation_failed` signifie que le service ne propose pas cette autorisation.
`unauthorized` sur `add` indique une page refusée, expirée ou déjà utilisée. `renew` est refusé :
le serveur renouvelle seul les jetons, ce qui augmente la génération. Un client antérieur refuse
`connections.read` si une déclaration emploie `none` ou `account`.

### Génération attendue

`expected_generation` est la génération que l’utilisateur a sous les yeux, zéro
pour une nouvelle connexion. Une autre génération donne `stale_revision` sans
effet. Un ancien ordre de révocation n’annule donc pas un renouvellement plus
récent. `add` et `renew` rendent la génération suivante. `revoke` rend une
génération supérieure, avec un écart de deux si une écriture était restée en suspens.

- `add` sert aussi à reconnecter un service révoqué ou à changer `protocol` et
  `read_tools`. Le secret est alors à saisir de nouveau.
- Changer l’origine, le service, le nom du secret, l’adresse ou l’en-tête exige
  un autre `connection_id`, sinon `validation_failed`.
- `renew` exige une connexion active et déclarée.
- `revoke` rend le secret inutilisable et conserve la déclaration. Elle reste
  possible si l’espace est suspendu ou si ses droits ont plus de 24 heures.
- Un espace garde au plus 128 connexions, révoquées comprises, et 128 Kio de
  déclarations. Au-delà, `add` répond `resource_limit`.

### Reçu et réponse perdue

Le reçu est enregistré dans la même transaction que l’effet. Renvoyer le même
`body` rend le premier résultat, même après d’autres changements. Le même
`operation_id` avec d’autres paramètres donne `operation_conflict`. Le secret
n’entre dans aucune empreinte : une répétition avec un autre secret rend aussi le
premier reçu, sans l’enregistrer. `operation.read` ne couvre pas ces opérations.

`unavailable` laisse le résultat incertain. Répéter la demande, puis relire
l’état. Si le coffre a refusé l’écriture, l’opération reste en échec sous cet
identifiant. Il en faut alors un nouveau.

Desktop garde le secret en mémoire seulement, jusqu’à la réponse. Il ne figure
dans aucune réponse, erreur ou journal. Le relais voit le nom de l’opération et
la taille du message.

## Horaires

`schedule.create` crée un horaire pour la révision en vigueur d’un déploiement
personnel confirmé. Elle ne lance aucun travail et ne prolonge aucun mandat.
Le même message peut remplacer un horaire en donnant son identifiant attendu.
Le [retrait](#suspension-et-retour-à-la-demande) reste une opération distincte.
Le prochain départ se lit dans l’[inventaire](#inventaire).

L’opération exige `schedules.manage` et la capacité `macro-server-schedules-1`.
Un espace invité ne peut ni l’annoncer (`capability_forbidden`) ni l’utiliser
(`capability_unavailable`). Un client antérieur refuse toute la réponse
`capabilities.read` si elle contient cette capacité. Ne l’annoncer qu’une fois
les clients à jour.

| Champ de `body` | Règle |
| --- | --- |
| `operation_id` | Identifiant durable, conservé pour toute répétition. |
| `deployment_id`, `expected_revision` | Révision que l’utilisateur a sous les yeux, jamais `null`. |
| `expected_schedule_id` | Avec `null`, créer uniquement en l’absence d’horaire à venir. Avec un identifiant, remplacer cet unique horaire. Champ omis pour les créations historiques. |
| `timing.first_at_ms` | Premier départ, en millisecondes Unix entières. Une seule écriture par instant garde l’empreinte stable. |
| `timing.time_zone` | Nom IANA du poste. Un décalage comme `+01:00` est refusé. |
| `timing.repeat` | `{kind}` pour `once`, `daily` ou `monthly`, `{kind, hours}` pour `hourly`, `{kind, weekdays}` pour `weekly`. Les jours vont de lundi (0) à dimanche (6) et comprennent celui du premier départ. |

Les réglages du lancement viennent du déploiement et ne figurent pas dans la
demande. La cible traite celle-ci dans cet ordre, sous un même verrou d’écriture :

1. `authorizeRequest`, avec les droits et la capacité actuels.
2. `inspectRetry`. Une répétition rend le reçu, même si le premier départ est
   passé ou si l’horaire a depuis été supprimé.
3. `inspectSchedule` : déploiement actif, révision, mandat valide, puis départ futur.
4. Le fuseau, le jour de semaine et l’heure locale. Une heure répétée au
   changement d’heure est ramenée à sa première occurrence, qui doit rester future.
5. L’écriture de l’horaire et de son reçu dans la même transaction.

Après la recherche du reçu, la cible vérifie l’horaire attendu sous le même
verrou que la révision. Un horaire changé ou plusieurs horaires encore actifs
donnent `stale_revision`. Un passage unique déjà traité ne compte plus.
Le remplacement annule les réservations encore sans exécution, conserve les
passages et donne un nouvel identifiant à l’horaire. Tout refus, même tardif,
annule la transaction entière et conserve la programmation précédente.

Avec `include_schedule_details: true`, `inventory.read` fournit
`schedule.details` contenant `schedule_id` et `repeat` pour un horaire unique,
sous réserve du droit `schedules.manage`. Les autres lectures gardent le format
initial. Si une ancienne instance refuse cette option, le client peut relire
l’inventaire simple. Il ne doit jamais retirer la précondition d’une écriture
pour la faire accepter par une ancienne instance.

Le résultat contient `schedule_id`, `deployment_id`, `deployment_revision`,
`first_at_ms` et `run_started: false`. `first_at_ms` est le premier départ retenu.
Il peut précéder celui de la demande, jamais le suivre. Afficher cette valeur.

Un refus arrive dans un message `error`, sans reçu ni nouvel horaire. Le même
`operation_id` peut donc resservir. Les motifs internes, comme
`deployment_suspended`, `mandate_expired` ou `schedule_date`, deviennent
`validation_failed` sur le réseau. Après une réponse perdue, renvoyer la même
demande ou lire le reçu avec `operation.read`.

## Suspension et retour à la demande

Ces trois opérations changent les départs d’un déploiement personnel confirmé.
Aucune ne lance, n’arrête ni ne répète une exécution. Les travaux en cours
continuent, et l’historique reste.

| Opération | Droit | Effet | Résultat, avec `deployment_id` et `deployment_revision` |
| --- | --- | --- | --- |
| `deployment.suspend` | `deployments.activate` | Refuse les nouveaux départs, même manuels. Garde l’horaire. | `state: "suspended"` |
| `deployment.resume` | `deployments.activate` | Admet les départs à partir du prochain horaire. | `state: "active"`, `run_started: false` |
| `schedule.clear` | `schedules.manage` | Efface tous les horaires du déploiement, suspendu ou non. | `schedule: "none"` |

Pour `schedule.clear`, le champ facultatif `expected_schedule_id` cible
l’unique horaire observé. Un identifiant périmé ou ambigu entraîne un refus.
Les anciennes demandes sans ce champ conservent le retrait global.

Elles exigent la capacité `macro-server-lifecycle-1`, distincte de celle des
horaires. Un serveur peut donc créer un horaire sans proposer ces opérations. Les
règles des [horaires](#horaires) sur les espaces invités et les clients antérieurs
s’appliquent. Desktop exige aussi `macro-server-receipts-1`.

`body` contient `operation_id`, `deployment_id` et `expected_revision`, jamais
`null`. La cible traite la demande dans cet ordre, sous un même verrou d’écriture à
partir de l’étape 2 :

1. `authorizeRequest`, avec les droits et la capacité actuels. Pour une reprise, la
   cible relit aussi la version installée, sans rien enregistrer.
2. `inspectRetry`. Une répétition rend le reçu, sans nouvel effet, même si l’état a
   changé depuis.
3. `inspectLifecycle` : déploiement, révision, puis état actuel. Un déploiement déjà
   dans l’état demandé, ou sans horaire à effacer, donne `stale_revision`. Relire
   l’inventaire.
4. Pour une reprise seulement, les contrôles d’un départ : politique de l’espace,
   mandat valide, droits de moins de 24 heures, connexions et modèles approuvés.
5. L’effet et son reçu dans la même transaction.

Suspendre et effacer ne font que retirer des départs. Un mandat expiré, des droits
anciens ou un espace suspendu par l’administrateur ne les empêchent donc pas. Une
reprise ne prolonge aucun mandat. Après une révocation, il faut un nouvel accord.

**Échéances passées.** La reprise écarte les échéances atteintes pendant la
suspension, dans sa propre transaction, avec le motif `deployment_suspended`. Sans
cela, le planificateur lancerait une échéance passée depuis moins d’une minute.

**Départ réservé.** Une échéance réservée dont l’exécution n’est pas encore
enregistrée n’est pas un travail admis. Suspendre ou effacer l’annule, avec le motif
`deployment_suspended` ou `SCHEDULE_CANCELLED`.

Un refus arrive dans `error`, sans reçu ni effet. Après une réponse perdue, lire le
reçu avec `operation.read` ou renvoyer le même `body`, y compris depuis une autre
session : le même `operation_id` n’a qu’un effet. Desktop attend cette réponse avant
de proposer une autre commande sur ce déploiement.

**Limite.** La révision ne change ni avec une suspension ni avec un horaire. Une
demande retardée peut donc agir si l’état est revenu à celui qu’elle attendait, par
exemple après une reprise et une nouvelle suspension depuis un autre appareil. Seule
l’expiration de l’enveloppe et de l’autorisation du relais borne ce délai.

## Lancement manuel

`run.launch` lance une fois la révision en vigueur d’un déploiement personnel
confirmé. Elle ne déplace aucun horaire et ne prolonge aucun mandat. L’état
d’une exécution se lit dans l’[inventaire](#inventaire) et son arrêt suit
[`run.stop`](#arrêt-et-réponses). Ses fils se lisent avec [`run.read`](#détail-dune-exécution).

L’opération exige `runs.launch` et la capacité `macro-server-launch-1`. Les règles
des [horaires](#horaires) sur les espaces invités et les clients antérieurs
s’appliquent aussi à cette capacité. Desktop ne propose le lancement que si
`macro-server-receipts-1` est également annoncée, pour pouvoir lire le reçu.

`body` contient `operation_id`, `deployment_id` et `expected_revision`, jamais
`null`. Les entrées et réglages confirmés viennent du déploiement. Le résultat
contient `run_id`, `deployment_id` et `deployment_revision`.

La cible traite la demande dans cet ordre :

1. `authorizeRequest`, avec les droits et la capacité actuels.
2. `inspectRetry`. Une répétition rend le reçu, même si le déploiement a depuis
   été suspendu ou mis à jour.
3. La préparation de la version, sans rien enregistrer.
4. Dans la transaction de départ, `inspectLaunch` : déploiement actif, révision,
   mandat valide, puis aucune exécution active ni échéance réservée pour ce
   déploiement. La cible y contrôle aussi ses droits, les connexions et les modèles.
5. L’écriture de l’opération et de l’exécution dans cette même transaction.
6. Le démarrage du travail, puis le reçu définitif.

### Réponses

L’exécution est enregistrée avant le reçu définitif, contrairement à un horaire.

| Réponse | Signification |
| --- | --- |
| Reçu `applied` | L’exécution `run_id` est enregistrée. Il ne dit rien de son résultat. Elle peut avoir été interrompue depuis et ne reprend jamais. |
| Reçu `pending` | L’opération est enregistrée et le démarrage n’est pas conclu. |
| Reçu `rejected` | Le démarrage a échoué après l’enregistrement. L’exécution est close et l’opération ne la relance pas, même si la cause disparaît. |
| Reçu `unknown` | Le départ ne peut pas être confirmé, par exemple après une restauration. Répéter l’opération rend cet état sans rien lancer. |
| `error` définitive | Cet envoi n’a créé ni exécution ni reçu. |
| `error` avec `retryable: true` | L’effet est inconnu. Garder le même `operation_id`. |

`deployment_busy` n’existe que pour cette opération et uniquement dans `error`.
`active_run_id` désigne l’exécution à ouvrir dans Operate. Il manque si la cible
ne la connaît pas encore, comme pour une échéance réservée. Les autres motifs
internes deviennent `validation_failed`.

### Réponse perdue

Une réponse perdue n’autorise jamais un second lancement. Desktop enregistre la
demande avant l’envoi, puis relit le reçu avec `operation.read` ou renvoie le même
`body`. Un autre appareil, ou le même après reconnexion, lit seulement le reçu.

Avant de créer un autre `operation_id` pour ce déploiement, Desktop appelle
`inspectRelaunch` avec tous les envois et toutes les lectures de l’opération
précédente. La fonction accepte dans deux cas :

- un reçu `applied` ou `rejected` correspond à la demande ;
- chaque envoi a reçu une erreur définitive autre que `operation_conflict`.

Sinon, elle répond `outcome_unknown`. En particulier, `not_found` ne prouve rien,
car l’envoi perdu peut encore arriver. Le refus d’une répétition ne prouve rien non
plus sur l’envoi précédent. Si le doute persiste, Operate l’affiche et demande de
vérifier les exécutions. Aucun nouveau lancement ne part automatiquement.

### Raccordement à `Launches`

[`Launches::handle_launch`](../../../../src-tauri/crates/macro-server/src/deployment/launch/manual.rs)
traite le lancement distant et la lecture de son reçu. Il conserve l’acteur
authentifié et l’empreinte des paramètres du contrat. Après une coupure, la
[relecture](../../../../src-tauri/crates/macro-server/src/deployment/launch/receipt.rs)
s’appuie sur l’opération et l’exécution dans SQLite. Le champ `run_id`
correspond à `server_runs.system_id`.

Pendant la préparation, avant toute écriture, une lecture répond
`unavailable`. Après enregistrement, le reçu reste `pending` pendant le
démarrage. Un échec enregistré donne `rejected`. Si le résultat de la
transaction est incertain, le serveur relit les lignes sous verrou d’écriture.
Une erreur de lecture laisse le résultat incertain pour le client.

## Arrêt et réponses

`run.stop` arrête une exécution entière. `question.answer` répond à une question
ouverte et `approval.resolve` accepte ou refuse une action. Ces opérations
restent possibles si le déploiement est suspendu ou son mandat révoqué.

| Opération | Droit | Capacité | `body`, avec `operation_id` | Résultat |
| --- | --- | --- | --- | --- |
| `run.stop` | `runs.stop` | `macro-server-stop-1` | `run_id` | `run_id` |
| `question.answer` | `decisions.respond` | `macro-server-decisions-1` | `run_id`, `thread_id`, `request_id`, `answer_salt`, `answer` | `run_id`, `thread_id`, `request_id` |
| `approval.resolve` | `tools.approve` | `macro-server-decisions-1` | Comme `question.answer` | Comme `question.answer` |

Aucun de ces droits n’en implique un autre. Lire le reçu exige aussi le droit de
l’opération d’origine. Les règles des [horaires](#horaires) sur les espaces
invités et les clients antérieurs s’appliquent aux deux capacités. Comme pour le
lancement, Desktop exige également `macro-server-receipts-1`.

### Demande visée

Desktop recopie `run_id`, `thread_id` et `request_id` de l’inventaire. `thread_id`
vaut `thread-` suivi du SHA-256, en hexadécimal minuscule, de l’identifiant de fil
du moteur. La cible recalcule cette valeur et ne cherche jamais à l’inverser.
Une demande partagée par plusieurs fils se résout une seule fois, depuis l’un d’eux.

L’inventaire ne donne pas la révision de la demande. Elle n’est pas nécessaire :
dans le moteur, un `request_id` désigne un contenu fixe et la révision ne change
qu’à la résolution. La cible transmet donc au moteur la révision qu’elle a relue
sur la demande encore ouverte.

### Réponses possibles

L’inventaire ne transmet ni formulaire, ni choix, ni texte de plan, ni détail
d’action. La cible n’accepte que ce que l’utilisateur a pu lire. Elle calcule
`accepts` pour `inspectAnswer` :

| Demande du moteur | Réponse acceptée | Traduction |
| --- | --- | --- |
| `question` | `decline` | `Question`, avec `{"action":"decline"}` |
| `question` dont le formulaire a un seul champ, de type `string`, sans liste de valeurs, et dont le titre est affiché en entier | `text` | `Question`, avec `action: "accept"` et le texte dans ce champ. Le moteur vérifie le format. |
| `ask` | `refuse` | `Decision`, `no`, commentaire vide |
| `ask` dont le titre est affiché en entier | `accept` | `Decision`, `yes`, commentaire vide |
| `approval` en entrée, titre intégral de moins de 200 caractères, sans description ni contenu supplémentaire, choix `yes` et `no` uniquement, refus terminal | `accept` ou `refuse` | `Approval`, respectivement `yes` ou `no`, commentaire vide |
| Autre étape à choix nommés | Aucune | |
| `plan` | Aucune | |

« Affiché en entier » signifie que `title` est identique au texte du moteur. Un
titre absent, coupé à 200 caractères ou ramené sur une ligne ne convient pas.

**Limites actuelles.** [`run.read`](#détail-dune-exécution) donne le texte complet
d’une demande, sans élargir les réponses acceptées. Restent à définir :

- un formulaire de plusieurs champs, un nombre, un booléen ou une liste de valeurs ;
- une étape à choix nommés hors du cas binaire ci-dessus ou un plan, même pour les refuser,
- l’accord sur une action au titre masqué, comme la lecture ou l’écriture d’un
  fichier désigné par son chemin sur le serveur ;
- un commentaire joint à une décision.

L’inventaire ne distingue pas ces cas d’avance. La cible répond
`validation_failed`, la demande reste ouverte et Operate doit l’indiquer.
L’utilisateur peut alors refuser si c’est possible, ou arrêter l’exécution.

### Traitement

1. `authorizeRequest`, avec les droits et la capacité actuels.
2. `inspectRetry`. Une répétition rend le reçu, même si la demande est résolue
   ou l’exécution terminée.
3. `inspectStop` ou `inspectAnswer`, sur l’état relu dans le journal du moteur
   après application des échéances.
4. L’écriture de l’opération, sans la réponse ni le sel. Elle est alors `pending`.
5. L’appel au moteur avec `operation_id` comme clé : `request_id` de
   `request_stop`, ou `answer_id` de `HumanSubmission`. Le moteur vérifie de
   nouveau l’état dans sa transaction et retient la première réponse valide.
6. Le reçu définitif.

| Motif de `inspectStop` ou `inspectAnswer` | Code sur le réseau |
| --- | --- |
| Exécution, demande ou fil inconnu, ou d’un autre espace | `not_found` |
| Exécution terminée ou en cours d’arrêt, demande résolue ou expirée | `stale_revision`. Relire l’inventaire. |
| Réponse envoyée à une approbation, ou l’inverse | `forbidden` |
| `request_held`, tour suspendu par un opérateur | `validation_failed` |
| `answer_unsupported`, réponse absente de `accepts` | `validation_failed` |

Ces refus arrivent dans `error`, sans reçu. Le même `operation_id` peut resservir.

### Reçus

| État | Arrêt | Réponse |
| --- | --- | --- |
| `pending` | Demandé. Du travail peut encore tourner. | Enregistrée, pas encore retenue par le moteur. |
| `applied` | Le moteur confirme la fin de tout travail (`Confirmed`). Les effets externes déjà produits subsistent. | Retenue par le moteur. L’action acceptée peut encore échouer ou être refusée par les permissions. |
| `rejected` | L’exécution s’est terminée avant l’arrêt. | Une autre réponse, l’échéance ou un arrêt est passé avant. |
| `unknown` | La fin ne peut pas être prouvée (`Uncertain`, `OperatorAttested`). | Le moteur ne peut pas confirmer la réponse. |

Dans les deux cas de `rejected` ci-dessus, `failure` vaut `stale_revision`.
Operate n’annonce l’arrêt qu’avec `applied`. Après un redémarrage, la cible relit
le moteur avec la même clé et ne lui renvoie jamais une réponse d’elle-même.

Après une réponse perdue, renvoyer le même `body` ou lire le reçu. Un nouvel
`operation_id` ne peut pas produire un second effet : le moteur n’arrête
l’exécution qu’une fois et ne retient qu’une réponse. `inspectRelaunch` n’a donc
pas d’équivalent ici. Un `stale_revision` ne dit pas quelle réponse a été retenue.
Seul le reçu de l’opération le confirme.

### Confidentialité des réponses

Le reçu nomme la demande, jamais la réponse, la décision ou le sel. Une empreinte
simple suffirait pourtant à deviner « accepter » ou un texte court. `answer_salt`
contient donc 32 octets aléatoires, propres à chaque opération et compris dans
`parameters_sha256`. Une répétition garde le même sel.

- La cible ne conserve ni le sel ni la réponse avec l’opération, dans un journal
  ou dans une erreur. Seul le moteur garde la réponse, dans l’historique privé de
  l’exécution.
- Desktop garde la réponse et le sel en mémoire seulement. Après un redémarrage,
  il lit le reçu avec `operation.read`.
- Le relais voit le nom de l’opération et la taille du message. `accept` et
  `refuse` ont la même longueur. La taille d’un texte reste observable.

### Raccordement restant

Ce contrat reste inactif en production. [Operate](../../../../docs/macro-server/connect.md#arrêt-et-réponses-dans-operate)
utilise un transport injecté. Le producteur ne doit annoncer chaque capacité
que si le service correspondant est disponible. Le relais HTTPS de test permet à Operate de répondre à une approbation
binaire produite par une version publiée. Les scénarios de questions utilisent
encore des demandes simulées.

## Fournisseurs personnels

Ces opérations règlent les fournisseurs de modèles d’un espace personnel. Elles
exigent `providers.manage`, qu’aucun autre droit ne remplace, et la capacité
`macro-server-providers-1`. Les règles des [horaires](#horaires) sur les espaces
invités et les clients antérieurs s’appliquent aussi à cette capacité.

| Opération | `body` | Résultat |
| --- | --- | --- |
| `providers.read` | Vide | Réglages et connexions, avec leurs générations. Jamais de clé. |
| `providers.configure` | `operation_id`, `expected_generation`, `providers`, `default_model` | Nouvelle génération et connexions, dans l’ordre demandé |
| `providers.renew` | `operation_id`, `connection_id`, `expected_generation`, `key` | Nouvelle génération de la connexion |
| `providers.revoke` | `operation_id`, `connection_id` | Génération révoquée |

- **Clé.** Elle ne figure que dans une demande scellée, en ASCII visible sans espace,
  8 192 caractères au plus. Aucune réponse ni erreur ne la contient.
- **Configuration.** La liste remplace la précédente. `key: null` garde la connexion
  telle quelle. `default_model` nomme un modèle déclaré et ne vaut `null` que sans fournisseur.
- **Destination.** Nom public en HTTPS, ou adresse du [réseau local](#fournisseur-du-réseau-local).
  Aucun champ ne déclare une adresse locale : la cible la classe elle-même.
- **Révocation.** Elle n’attend aucune génération et reste possible avec des droits
  validés depuis plus de 24 heures.

### Fournisseur du réseau local

La forme des messages ne change pas. `destination` contient une adresse IP littérale
sous sa forme canonique, avec un port facultatif. Tout nom local est refusé, `localhost` compris.

| Adresse | Schéma |
| --- | --- |
| `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7` | HTTPS |
| Machine du serveur : `127.0.0.0/8`, `::1` | HTTPS ou HTTP |

- **Refus.** HTTP vers une autre machine donne `insecure_destination`. Une adresse
  publique, de lien local, partagée (`100.64.0.0/10`) ou IPv4 dans IPv6 donne `validation_failed`.
- **Clé.** Elle reste exigée. Si le fournisseur n’en demande pas, envoyer une valeur factice.
- **Accord.** La configuration n’autorise aucun appel. Chaque publication exige un
  accord `local_network` pour l’adresse de chaque agent. Si l’hôte ne qualifie pas
  cette capacité, la publication est bloquée.

**Répétition.** Ces opérations n’ont pas de [reçu](#reçus-et-répétitions) lisible par
`operation.read` : `parameters_sha256` porterait sur la clé. La cible enregistre
l’opération sans la clé ni son empreinte. Après une réponse perdue, renvoyer la même
demande avec le même `operation_id` et les mêmes clés rend le même résultat. Des clés
différentes ne sont pas détectées : le premier résultat est rendu.

| Refus | Code |
| --- | --- |
| Génération dépassée | `stale_revision`. Relire avec `providers.read`. |
| Droits validés depuis plus de 24 heures, ou autre génération de droits | `stale_rights` |
| Droit absent, espace suspendu ou retenu | `forbidden` |
| Modèle par défaut sans connexion active, déclaration refusée | `validation_failed` |
| Coffre ou base indisponible | `unavailable`. Répéter la demande, puis relire l’état si l’échec persiste. |

Le [parcours Desktop](../../../../docs/macro-server/providers-setup.md#dans-desktop)
transmet l’enveloppe scellée par le relais. En cas de remise directe par le
propriétaire, le contrat limite sa durée à cinq minutes. Le paquet actuel ne
propose pas de commande de remise directe pour ces réglages.

## Mandats

Un mandat lie le compte, l’instance, l’espace, le déploiement, sa révision et
l’empreinte du plan. Il expire **24 heures après la dernière validation par
Connect**. L’expiration est exclue : à 24 heures pile, le départ est refusé.
Le premier délai part de la vérification des droits faite par Connect pour
`publication.confirm`.

- **Départ.** `evaluateDeparture` contrôle la portée, l’état et l’heure. Elle
  exige la plus grande heure déjà enregistrée par l’instance. Un redémarrage
  ou une horloge reculée ne prolonge donc pas le délai.
- **Reconnexion.** L’instance lit `mandate.sync` jusqu’à `complete`, applique
  les révocations dans SQLite, puis appelle `mandate.validate` avec la dernière
  séquence appliquée. La séquence est continue et propre à l’instance. Connect
  refuse la validation avec `revocations_pending` s’il en connaît une autre.
- **Réponse lente.** `admitMandateValidation` compte le délai depuis l’envoi
  de la requête. Une révocation appliquée entre-temps annule la réponse.
- **Révocation.** Elle vaut pour toutes les révisions du mandat et reste
  définitive. Reprendre les départs demande un nouvel accord et un nouvel
  identifiant. Dissocier un appareil ne révoque pas le mandat.

Connect ajoute chaque révocation à la séquence de l’instance, qui la lit par
`mandate.sync`, même sans coupure. Le reçu de `mandate.revoke` reste `pending`
jusqu’à l’application par la cible, confirmée par `applied_through_sequence`.
Dans `mandate.sync`, le champ facultatif `applied_through_sequence` doit être
égal à `after_sequence`. L’instance l’envoie uniquement pour la séquence
déjà inscrite en base. Une lecture sans ce champ ne confirme rien. Ainsi,
la synchronisation suivante confirme aussi la révocation du dernier mandat
sans demander son renouvellement. Tant que la confirmation manque,
Desktop l’affiche comme une révocation en attente. C4 fixe le rythme de lecture.

### Droits de l’espace

L’instance ne lance un départ que si le mandat **et** les droits de son espace
ont chacun été validés depuis moins de 24 heures. `mandate.validate` seul ne
date que le mandat. L’extension facultative `macro-server-space-rights-1` y joint
une preuve distincte pour l’espace. Elle est inactive par défaut.

| Autorisation | Génération | Change avec |
| --- | --- | --- |
| Droits d’un appareil | `rights.generation` | `rights.set`, puis `rights.publish` |
| Droits de l’espace, donc de l’instance | `rights_generation` de l’association | Une nouvelle association |

Ces deux générations sont indépendantes, même si elles valent toutes deux 1 au
départ. Aucune ne remplace l’autre.

**Négociation.** Le relais ajoute `extensions: ["macro-server-space-rights-1"]`
à sa réponse `GET /`. Sans cette annonce, l’instance n’envoie pas le champ et
rien ne change. Un relais antérieur refuse tout le message s’il le reçoit. Un relais
à jour mais sans autorité répond `forbidden`. L’extension n’est pas une capacité
de l’instance et ne figure jamais dans `capabilities.read`.

**Demande.** `body.space_rights` contient `space_id` et `rights_generation`,
relus dans la base de l’instance.

**Preuve.** `result.space_rights` contient exactement :

| Champ | Règle |
| --- | --- |
| `account_id`, `instance_id` | Ceux du message, sinon `result_scope` |
| `space_id`, `rights_generation` | Ceux de la demande |
| `validated_at` | Date du contrôle, égale à celle du mandat |
| `applied_through_sequence` | Celle du mandat, donc la dernière révocation connue de Connect |

La preuve est présente si, et seulement si, elle est demandée. Connect ne la
signe pas : elle ne vaut que pour l’instance qui l’a reçue en TLS du relais
configuré. Une copie ne prouve rien.

**Côté Connect.** Après `inspectMandateValidation`, `inspectSpaceRightsValidation`
exige sur le même état un relais ayant autorité sur ces droits, un compte et une
instance encore actifs, l’espace associé, la génération courante et la dernière
séquence. Une session de service ouverte ne suffit pas. Tout refus vaut pour la
demande entière : ni le mandat ni les droits ne sont prolongés.

| Cause | Code |
| --- | --- |
| Relais sans autorité, compte retiré ou instance révoquée | `forbidden` |
| Autre compte, instance ou espace | `not_found` |
| Génération différente | `stale_rights` |
| Révocation connue et non appliquée | `revocations_pending` |

**Côté instance.** `admitSpaceRightsValidation` compare la preuve à l’espace relu
en base et rend `rights_validated_at_ms`, soit la plus ancienne des deux dates :
`validated_at` ou l’envoi de la demande. Une réponse lente ou un relais en avance
ne donne donc aucun délai. Elle refuse une date antérieure à celle enregistrée.
Une session, `mandate.sync`, `rights.publish` ou un mandat renouvelé sans preuve
ne modifient jamais cette date.

#### Application par le producteur Rust

Le [producteur](../../../../src-tauri/crates/macro-server/src/connect/producer.rs)
relit les extensions à chaque ouverture de session. Après synchronisation des
révocations, il joint la demande si la session le permet. Il vérifie la réponse
avec `admit_validation` et, si la preuve est demandée, `admit_space_rights`.
Une preuve absente ou incohérente fait échouer tout l’échange.

Le [stockage](../../../../src-tauri/crates/macro-server/src/connect/store.rs)
relit l’espace et vérifie les deux autorisations sous `BEGIN IMMEDIATE`.
Il exige `hold = 'none'`, la même origine, le même compte, la même instance,
le même espace, la même génération, l’ancienne date et la même séquence de
révocations. Il compare aussi l’heure à la dernière observation durable.
Si le mandat a changé entre-temps, la nouvelle date des droits est annulée
avec le reste de la transaction. La génération et les appareils restent inchangés.

#### Espace sans mandat

La preuve précédente accompagne un mandat. L’extension facultative
`macro-server-space-renewal-1` la donne aussi à un espace qui n’en a aucun à renouveler.
C’est une route du relais, pas une opération : le schéma des messages ne change pas.
**Proposition appliquée par Macro Connect local et Macro Server, à valider avec tout autre relais.**

`POST /instances/{id}/space-rights`, avec la session de service :

```json
{"contract": "macro-server-1", "applied_through_sequence": 0, "space_rights": {"space_id": "…", "rights_generation": 1}}
```

La réponse contient exactement `contract` et `space_rights`, la même preuve que
ci-dessus. Les règles de date, de portée, de génération et de révocation sont identiques
des deux côtés. Un refus est une réponse HTTP avec `{contract, code}`.

- L’instance synchronise les révocations, puis appelle cette route seulement si elle n’a
  aucun mandat actif et si le relais annonce l’extension.
- Des droits expirés peuvent revenir : la preuve date d’un nouveau contrôle du compte.
- Aucun mandat n’est créé ni prolongé. Un départ exige toujours les deux autorisations.

## Inventaire

`inventory.read` donne en une seule réponse ce qu’Operate affiche pour un espace
personnel : déploiements, prochains départs, exécutions et requêtes ouvertes.
Elle ne modifie aucune ressource et ne laisse aucun reçu. Une nouvelle lecture utilise un
nouveau `request_id`.

L’opération exige `server.read` et la capacité `macro-server-inventory-1`. Les
règles des [horaires](#horaires) sur les espaces invités et les clients
antérieurs s’appliquent aussi à cette capacité. Le corps vide conserve le
format historique. Les options `include_departures: true`, `include_context: true`
et `publication_source` sont indépendantes et peuvent se combiner. Une instance
antérieure peut refuser une option inconnue. Dans ce cas, le client peut refaire
la lecture sans cette option avec un nouveau `request_id`. La demande ne
choisit ni l’espace ni l’appareil, qui viennent de la session authentifiée.

### Droits par section

| Donnée | Droit |
| --- | --- |
| `space_id`, `server_label`, `observed_at`, `rights` | `server.read` |
| `deployments`, avec `schedule` | `deployments.read` |
| `publication_target`, sur demande explicite | `deployments.read`, `deployments.publish` et `deployments.activate` |
| `runs`, avec `requests` et `runs_truncated` | `runs.read` |
| `last_result`, `active_run_id` et `departures` d’un déploiement | `deployments.read` et `runs.read` |
| `started_at_ms` et `version` d’une exécution avec contexte | `runs.read` |
| `deployment_id` d’une exécution avec contexte | `runs.read` et `deployments.read` |
| `launch_context` d’un déploiement | `deployments.read` et au moins un droit parmi `runs.launch` et `schedules.manage` |

Une section vaut `null` si son droit manque, et une liste vide si elle n’a aucun
élément. Sans `runs.read`, `last_result` et `active_run_id` valent `null` et
`runs_truncated` vaut `false`. Lire un horaire ou une requête ne permet ni de
créer l’un (`schedules.manage`), ni de répondre à l’autre (`decisions.respond`,
`tools.approve`).

### Contenu

- **Déploiement.** Seuls figurent ceux qui ont un mandat Connect pour cette
  instance. `schedule` donne le prochain départ non traité, même si le
  déploiement est suspendu, ou `null` s’il n’y en a aucun. `last_result` est le
  résultat de la dernière exécution terminée.
- **Cible de publication.** Architect peut envoyer dans `publication_source`
  la source de `publication.begin`. La réponse contient alors `publication_target`
  au format de sa cible. Une correspondance exacte de la bibliothèque et du
  système donne `update` avec `deployment_id` et `expected_revision`, quelle
  que soit la version à publier. Sans correspondance accessible, la cible vaut
  `new`. La demande est refusée si un droit manque.
  Après restauration et levée de la retenue, un déploiement conservé dont le
  mandat est révoqué peut être ciblé si le reçu de restauration atteste son
  espace et son ancienne instance pour le même compte et le même relais.
  Cette recherche n’ajoute rien aux listes de déploiements et d’exécutions.
  Le serveur vérifie à nouveau la révision lors de la publication. Seule la
  confirmation du nouveau plan crée un mandat pour la nouvelle instance.
- **Échéances sans lancement.** Sur demande, `departures` donne au plus les trois
  dernières plages refusées, échouées ou interrompues par déploiement de cette
  instance, de la plus récente à la plus ancienne. Le champ est absent sans
  résultat ou sans les deux droits. `first_due_at_ms` et `due_at_ms` bornent la
  plage en UTC et coïncident pour une échéance isolée. `reason` décrit le motif
  enregistré au départ. Seul un conflit peut indiquer `blocking_run_id`, si
  l’exécution est encore en cours et figure dans la réponse. Le corps vide
  garde le format historique.
- **Mandat.** `mandate_id`, `revision` et `plan_sha256` servent à le relire avec
  `mandate.read`. L’inventaire ne dit pas si un départ est autorisé.
- **Exécution.** `report_summary` est un extrait du rapport, ou `null`. Une
  exécution terminée n’a aucune requête. Avec `include_context`, chaque
  exécution indique son départ réel en millisecondes UTC et le numéro de
  version de la révision exécutée. Le lien au déploiement, lorsque les deux
  lectures sont autorisées, garde son identité même si la version active
  change ou si le déploiement disparaît de la liste.
- **Contexte de lancement.** Avec `include_context`, le serveur peut joindre
  `launch_context` pour un mandat actif. `models` regroupe au plus huit couples
  distincts `provider_id · model_id` du plan actif. Chaque identifiant tient
  sur 56 caractères ASCII, commence par une lettre ou un chiffre et accepte
  aussi les points, tirets et tirets bas. `capabilities` regroupe les codes
  distincts des permissions du plan, avec `models` si un modèle est prévu.
  Le résumé exclut les entrées, destinations, chemins, commandes, noms d’outils
  et secrets. Si un libellé est refusé ou la liste trop longue, le résumé
  entier est absent. Des effets restent possibles dans ce cas. Le résumé ne
  remplace ni la vérification du mandat ni l’accord de lancement.
- **Requête.** Seules les requêtes ouvertes figurent, une fois par fil concerné.
  `question` attend une réponse, `approval` un accord ou un choix. `title` vaut
  `null` si le moteur n’a attesté aucun texte à afficher.

Les extraits tiennent sur une ligne de 200 caractères au plus. Le contenu des
fils, les rapports complets, les entrées, les connexions et les chemins du
serveur n’y figurent jamais.

### Lecture cohérente et bornée

La cible enregistre d’abord son heure, comme pour un départ. Dans une même
transaction, elle relit ensuite les droits, exécute `authorizeRequest` et lit
toutes les sections. `observed_at` est la plus grande heure enregistrée. Elle ne
recule donc jamais, même après un redémarrage.

La réponse n’a pas de pages. Elle est limitée à 128 déploiements,
128 exécutions, 32 requêtes par exécution et à la taille d’un message. Si tout
ne tient pas, la cible retire des exécutions terminées, en commençant par les
plus anciennes, et met `runs_truncated` à `true`. Elle ne retire jamais un
déploiement, une exécution en cours ou une requête. Si le reste dépasse encore
une limite, elle répond `resource_limit`. Une lecture qu’elle ne peut pas rendre
complète et cohérente donne `unavailable`.

`validateMessage` contrôle les sections, les doublons et la présence de chaque
exécution active et sa correspondance avec le déploiement lorsqu’elle est
indiquée. `validateExchange` exige la génération de droits demandée et
contrôle que les champs correspondent aux options de la demande. La
cible peut avoir retiré une donnée sans que Desktop puisse le détecter.

### Cloisonnement

La cible lit uniquement la base de l’espace associé à l’instance. Une autre
instance ou un autre compte donne `not_found`. À la réception, `validateOpened`
compare aussi `space_id` et l’appareil de `rights` à l’association et à la
session. Tout écart donne `result_scope` et la réponse entière est rejetée.

### Correspondance avec `read()`

Le port de [`operateServerInboxStore`](../../../../src/stores/operateServerInboxStore.ts)
reçoit l’inventaire après ces contrôles. L’[adaptateur Desktop](../../../../src/services/operateInventory.ts)
convertit les noms selon les règles suivantes.

| Contrat | Port |
| --- | --- |
| Configuration du relais | `origin`, jamais lu dans la réponse |
| `observed_at` | `observedAtMs`, en millisecondes |
| Section `null` | Liste vide. `rights.permissions` indique que le droit manque. |
| `schedule`, `last_result`, `active_run_id` ou `report_summary` à `null` | Champ absent |
| `title` à `null` | Texte générique traduit, selon `kind` |
| `runs_truncated` | `runsTruncated` signale un historique partiel dans Operate. |

Desktop remplace toute la lecture précédente. Une erreur de transport garde le dernier état
daté, hors ligne, tant que les droits le permettent. `mandate.read` arrive après l’inventaire :
si la révision ou le plan ont changé entre-temps, recommencer la lecture entière.

## Détail d’une exécution

`run.read` donne le rapport entier d’une exécution, ses questions et ses approbations
avec leurs réponses. Elle ne modifie aucune ressource et ne laisse aucun reçu. L’[inventaire](#inventaire)
garde ses extraits et ses bornes.

L’opération exige `runs.read`, qu’aucun autre droit ne remplace, et la capacité
`macro-server-details-1`. Les règles des [horaires](#horaires) sur les espaces invités
et les clients antérieurs s’appliquent.

| Champ de `body` | Règle |
| --- | --- |
| `run_id` | Exécution de l’inventaire. |
| `thread_id` | Un seul fil, ou `null` pour l’exécution entière. Le rapport ne figure que dans ce second cas. |
| `cursor` | `null` pour la première page, puis `content_sha256` et `next` de la page précédente. |

### Contenu

Le résultat est une suite de textes, les `parts` : le rapport, puis chaque demande dans
l’ordre où le moteur l’a ouverte. `request` vaut `null` pour le rapport.

| `section` | Contenu |
| --- | --- |
| `report` | Rapport dont l’inventaire donne l’extrait. Pour un flux sans modèle réussi, la sortie de la dernière commande directe approuvée du flux principal est admissible. Absent tant que l’exécution est en cours. |
| `prompt` | Question, titre de l’approbation ou plan entier. Vide si le moteur n’a aucun texte. |
| `description`, `content`, `choices` | Précisions, contenu soumis à l’approbation et réponses possibles. |
| `answer`, `comment` | Réponse retenue par le moteur et son commentaire. |

`state` vaut `open`, `submitted`, `resolved`, `expired` ou `cancelled`. `outcome` résume
la réponse : `accepted`, `refused`, `declined` ou `answered`. Une exécution terminée garde ses
demandes, y compris après un redémarrage.

### Pages

La cible relit tout le contenu à chaque page et ne garde rien entre deux pages. Seule la
dernière partie d’une page peut être coupée. `offset` compte des caractères Unicode, et
`next` désigne exactement la suite. Une page tient dans un message et compte au plus 64 parties.

- Contenu modifié entre deux pages : `stale_revision`. Reprendre avec `cursor: null`.
- Exécution supprimée, inconnue ou d’une autre association, ou fil inconnu : `not_found`.
- Plus de 4 Mio de texte ou de 1 024 demandes : `resource_limit`. Rien n’est coupé en silence.

### Données protégées

- Les chemins du serveur et les secrets reconnaissables sont remplacés par `•••` **avant** le
  découpage, et `redacted` le signale. Une page contenant l’un d’eux est refusée par le schéma.
  Un secret sans forme connue ne peut pas être reconnu.
- La valeur d’un champ déclaré comme mot de passe est masquée.
- La commande et les arguments d’une action restent sur le serveur. `withheld` le signale.
- Les échanges avec le modèle, les entrées et les fichiers de travail ne sont pas transmis.

La cible relit l’association et les droits dans la transaction qui lit le contenu. À la
réception, `validateOpened` compare `space_id` à l’association. Desktop garde le texte en mémoire
seulement et l’efface quand la vue se ferme, quand l’accès change ou quand l’exécution disparaît.

## Reçus et répétitions

| État | Lecture dans Desktop |
| --- | --- |
| `pending` | Demande enregistrée, effet non confirmé. |
| `applied` | Effet confirmé par la cible, avec son résultat. |
| `rejected` | Refus définitif, avec un code sans diagnostic privé. |
| `unknown` | Effet incertain. Vérifier avant toute nouvelle demande. |

La cible conserve le reçu avec l’effet dans la même transaction. La clé est le
compte, l’instance et `operation_id`. `inspectRetry` rend le reçu si l’acteur,
l’opération et l’empreinte des paramètres sont identiques. Sinon, elle répond
`operation_conflict`. Une nouvelle tentative utilise un nouveau `request_id`.
Un autre appareil autorisé, ou le même après reconnexion du compte, lit le reçu
avec `operation.read` au lieu de renvoyer la commande.

Les empreintes sont des SHA-256 de `canonicalJson({domain, value})`. Ce JSON a
des clés triées et n’accepte que des entiers sûrs. Les nombres saisis voyagent
donc en texte. Les empreintes de fichiers portent sur les octets bruts.

## Travaux d’intégration

- **C4.** Définir la session de service, le défi de signature machine, les routes et la négociation avec le relais, implémenter
  HPKE et la preuve de possession des clés, puis transporter ces messages
  sans élargir les énumérations v2.
- **C5.** Conserver l’heure maximale observée et contrôler le mandat avant de
  réserver une échéance.
- **C6, C7 et I5.** Développer sur `fixtures`. Une simulation ne valide aucun
  parcours distant.
- **I2.** Ajouter les invitations, leur preuve d’acceptation et le retrait d’un compte. Ici, `invited` ne
  sert qu’aux règles des capacités, des droits et des plans.
