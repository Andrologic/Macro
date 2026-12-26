# Macro Connect pour les serveurs personnels

Socle local du service qui associe un serveur personnel à un compte et transmet
ses échanges avec Desktop. Il applique le
[contrat `macro-server-1`](../../contracts/macro-pilot/v2/macro-server/contract.md)
et les routes de [`connect.md`](../../docs/macro-server/connect.md#routes-proposées).
**Il n’est pas déployé.** Il a été [essayé avec le Macro Server installé](#avec-le-vrai-macro-server),
en HTTPS local et avec des comptes synthétiques.

| Fichier | Rôle |
| --- | --- |
| [`accounts.ts`](src/accounts.ts) | Identité de l’appareil et, en option, statut du compte. |
| [`service.ts`](src/service.ts) | Association, sessions, droits, révocations et livraisons. |
| [`store.ts`](src/store.ts) | SQLite, migrations et verrou du processus. |
| [`http.ts`](src/http.ts) | Routes, lecture des corps et codes HTTP. |
| [`config.ts`](src/config.ts), [`main.ts`](src/main.ts) | Configuration et démarrage. |
| [`admin.ts`](src/admin.ts) | Décisions locales de l’opérateur. |
| [`deletion-client.ts`](src/deletion-client.ts), [`deletion-socket.ts`](src/deletion-socket.ts) | Transmission locale des suppressions au relais. |

Le [relais de recette](../../dev/macro-server/relay/README.md) reste un outil de
test. Le service ne l’importe pas, ce qu’un test vérifie.

## Lancer

Depuis la racine du dépôt, après `bun install --frozen-lockfile` :

```sh
bun services/macro-connect/src/main.ts
```

| Variable | Valeur |
| --- | --- |
| `MACRO_CONNECT_MODE` | `development` par défaut. En exploitation, indiquer `production` pour exiger la source de statut et le socket de suppression au démarrage. |
| `MACRO_CONNECT_DELETION_SOCKET` | Chemin absolu du [socket Unix de suppression](#raccorder-la-suppression-dun-compte), obligatoire en production. Sans cette variable en développement, aucune écoute Unix. |
| `MACRO_CONNECT_ORIGIN` | Obligatoire. Origine HTTPS publique, incluse dans chaque preuve signée. |
| `MACRO_CONNECT_ACCOUNT_ORIGIN` | Obligatoire. Origine HTTPS du service qui répond à `GET /pilot/v1/me`. |
| `MACRO_CONNECT_DATABASE` | Obligatoire. Chemin absolu de la base. Son dossier doit exister. |
| `MACRO_CONNECT_REPLACEMENT_KEY` | Chemin de la clé privée Ed25519 dédiée au remplacement, au format PEM. Facultatif. Sans elle, les deux routes de remplacement sont indisponibles. |
| `MACRO_CONNECT_TLS_CERT`, `MACRO_CONNECT_TLS_KEY` | Fichiers PEM, toujours ensemble. Sans eux, l’écoute se limite à la boucle locale, derrière un proxy TLS. |
| `MACRO_CONNECT_ACCOUNT_CA` | Facultatif. Autorité PEM à la place de celles du système, pour le service de comptes. |
| `MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN` | Obligatoire en production. Origine HTTPS de la [source de statut](#statut-du-compte-sans-desktop). |
| `MACRO_CONNECT_ACCOUNT_STATUS_TOKEN_FILE` | Obligatoire avec la précédente. Fichier du jeton de service, fermé aux autres utilisateurs. |
| `MACRO_CONNECT_ACCOUNT_STATUS_CA` | Facultatif. Autorité PEM à la place de celles du système, pour cette source. |
| `MACRO_CONNECT_HOST`, `MACRO_CONNECT_PORT` | `127.0.0.1` et `8787` par défaut. |

Desktop n’utilise qu’une origine. Un routeur doit donc envoyer `/pilot/v1/*` au
service de comptes et `/pilot/v2/macro-server*` à ce service. Son délai d’attente
doit dépasser 60 secondes. Les [exemples d’exploitation](ops/README.md)
précisent les deux écoutes TLS, les comptes Unix et les dossiers privés.

## Identité

Le service ne crée aucun compte ni aucune session d’appareil. Pour chaque requête,
il présente le jeton Bearer de l’appareil à
[`GET /pilot/v1/me`](../../docs/macro-pilot/native-transport.md). Il en tire le
compte, la session et l’appareil, puis les compare au message.

- La réponse suit les schémas v1 et n’est jamais mise en cache.
- Un refus donne 401. Une panne ou une réponse inattendue donne 503, jamais un accès.
- La session est vérifiée de nouveau avant de créer l’instance, de remettre une
  livraison, d’autoriser un effet et de rendre une réponse.

**Contrat vérifié localement le 26 décembre 2026.** [`account-check.ts`](test/account-check.ts)
a passé 25 contrôles avec un proxy simulé puis 32 avec Nginx 1.24, le programme de
comptes et le relais en mode `production` dans trois processus distincts. Les deux
services utilisent SQLite sur disque. Le fournisseur GitHub est simulé dans les deux essais.

| Constat | Conséquence |
| --- | --- |
| Session active | `/me` donne le compte, la session et l’appareil attendus. |
| Session fermée, compte supprimé ou jeton inconnu | Même 401. Un refus ne prouve donc jamais une suppression. |
| Toutes les sessions révoquées | Le compte reste `active`, ses droits se renouvellent et rien n’est transmis. |
| Suppression | Le statut devient `inactive` aussitôt. Connect n’est retiré qu’après la commande. |
| Socket absent, service de comptes tué, puis réponse perdue | La tâche reprend au démarrage et les premières dates sont conservées. |
| Nouvelle connexion après une suppression | Autre `account_id`, qui peut associer un serveur. |

Pour le relancer, préparer une copie du service de comptes avec ce raccordement, y exécuter
`bun install --frozen-lockfile` et `bun run build`, puis passer son dossier. Il faut Node 24.14 ou
ultérieur dans le `PATH`. Le script crée sa propre base et n’atteint aucun compte existant :

```sh
bun --no-env-file services/macro-connect/test/account-check.ts "$accounts"
bun --no-env-file services/macro-connect/test/account-check.ts "$accounts" --nginx "$(command -v nginx)"
```

Définir `accounts` au chemin de la copie compilée. La seconde commande démarre
Nginx au premier plan sur des ports éphémères de la boucle locale avec le modèle
`ops/nginx/pilot.conf.example` des comptes et [edge.conf](ops/edge.conf).
Elle vérifie entre autres deux certificats distincts, le routage public et privé,
les attentes réelles de 25 et 60 secondes, la perte de la source de statut et
les retraits après redémarrage du relais. Les journaux du proxy se limitent
au service, à la date, à la durée et au code HTTP.

Le parcours tourne sous une identité Unix. Dans un conteneur séparé sans réseau,
deux utilisateurs distincts ont aussi transmis une confirmation via le socket
et obtenu le même reçu après redémarrage. Le compte émetteur ne pouvait ni
remplacer le socket ni accéder au dossier privé du relais. Un utilisateur
extérieur au groupe n’a pas pu transmettre la commande.

Dans une [VM avec systemd](ops/README.md#reprise-après-une-panne), le
programme de comptes a retransmis une suppression restée en attente pendant
une panne du relais. Le second compte a conservé ses droits après redémarrage.
La [recette avec le paquet signé](../../dev/macro-server/system-test/account-lifecycle.md)
vérifie aussi le renouvellement sans mandat, l’arrêt de l’espace et sa purge
après le délai de conservation. Elle applique les [unités et la sonde de
préproduction](ops/preproduction.md) avant de simuler la connexion GitHub.

Les comptes synthétiques n’existent que dans [`test/`](test/accounts.ts), derrière un
vrai serveur HTTPS séparé.

Le [parcours avec Desktop](../../docs/macro-server/desktop-session.md#essai-avec-le-service-de-comptes-et-nginx)
ajoute au contrôle Nginx la connexion d’un poste sans session préalable,
l’association d’un espace Rust, la reprise après interruption de l’IPC et la
lecture de deux rapports dans Operate.

## Statut du compte sans Desktop

`/me` exige le jeton d’un appareil. Quand Desktop est absent, seule une source
autorisée peut donc confirmer que le compte est actif. La révision `ca85c8d33` du service de
comptes fournit `macro-account-status-1`. **Elle a été testée localement et reste à fusionner
dans `develop` puis à déployer.**

`POST /internal/v1/account-status`, en HTTPS, avec le jeton de service en Bearer
(32 octets aléatoires en base64url) :

```json
{"contract": "macro-account-status-1", "request_id": "request:…", "account_id": "account:github:1"}
```

La réponse 200 reprend exactement ces trois champs et ajoute les deux suivants :

| Champ | Règle |
| --- | --- |
| `state` | `active` ou `inactive`. Un compte inconnu, suspendu ou supprimé est `inactive`. |
| `observed_at` | Date UTC en `Z` à laquelle la source a lu cet état chez l’autorité. Jamais la date d’une copie en cache présentée comme récente. |

Chaque demande de renouvellement pose une nouvelle question. Rien n’est mis en cache.

| Situation | Effet |
| --- | --- |
| `active`, date à moins de 60 secondes de l’horloge du service | Renouvellement |
| `inactive` | `forbidden`. Ce refus n’est pas définitif, contrairement à `withdraw-account`. |
| Panne, délai de cinq secondes, redirection, autre statut HTTP, champ absent ou ajouté, autre compte ou autre demande, date trop ancienne ou future | `unavailable`, sans aucune prolongation |

Le jeton prouve l’identité de ce service auprès de la source. TLS prouve celle de la
source. La réponse n’est pas signée et ne peut pas servir à un tiers.

### Renouvellement

Avec une source, `GET` sur le préfixe annonce `macro-server-space-rights-1` et
`macro-server-space-renewal-1`. Pour
chaque `mandate.validate`, le service procède dans cet ordre :

1. Vérifier la session, le retrait local du compte, les révocations connues, le
   mandat, l’espace et la génération de l’association. Un refus n’interroge pas la source.
2. Demander le statut du compte.
3. Répéter tous les contrôles du point 1 dans la transaction qui répond. Un retrait ou une
   révocation enregistrés pendant l’attente l’emportent.

Le mandat et les droits reçoivent la même date : la plus ancienne entre l’envoi de la
question et `observed_at`. Une source lente ou en avance ne donne donc aucun délai.
Une source en retard peut donner une date antérieure à celle déjà enregistrée :
l’instance la refuse et réessaie cinq minutes plus tard.

Tant que la source confirme le compte, les droits se renouvellent sans limite de durée.
Si la source, ce service ou le réseau s’arrête, les départs cessent 24 heures après la
dernière validation. Le mandat demandé sans preuve des droits suit la même règle.

**Espace sans mandat.** `/space-rights` suit le même ordre et la même règle de date,
sans mandat. Macro Server l’appelle toutes les 30 minutes tant qu’il n’a aucun mandat
actif. Sans cet appel, un espace inactif depuis 24 heures refusait même la configuration
d’un fournisseur (`rights_expired`). Des droits déjà expirés reviennent dès que la source
confirme le compte. Cette preuve n’autorise aucun départ : il faut toujours un mandat valide.

**Sans source**, aucune des deux extensions n’est annoncée et une demande de preuve reçoit
`forbidden`. Le mandat seul reste renouvelé, mais les départs s’arrêtent 24 heures après
l’association. Le service le signale à son démarrage.

## Routes

Préfixe : `/pilot/v2/macro-server`. Tout est en `POST`, sauf la négociation.

| Route | Accès |
| --- | --- |
| `GET` sur le préfixe | Libre. `{contracts: ["macro-server-1"]}`, avec `macro-server-account-deletion-1` et `macro-server-device-rights-1` dans `extensions`. Une source de statut ajoute les deux extensions de renouvellement. |
| `/offers/challenges`, `/instances/{id}/sessions/challenges` | Libre |
| `/offers` | Preuves Ed25519 de la machine et de l’espace |
| `/offers/{id}/poll`, `/offers/{id}/decision` | Jeton de l’offre |
| `/instances/{id}/sessions` | Preuve Ed25519 de l’instance |
| `/instances/{id}/revocation/challenges` | Libre. Défi à usage unique de deux minutes. |
| `/instances/{id}/revocation` | Preuve Ed25519 de l’instance, même révoquée |
| `/instances/{ancienne}/offers` | Offre de remplacement signée par la machine et l’espace |
| `/instances/{nouvelle}/replacement` | Session de la nouvelle instance |
| `/instances/{id}/recovery` | Session de service de la nouvelle instance |
| `/instances/{id}/space-rights` | Session de service. Droits de l’espace [sans mandat](#renouvellement). |
| `/instances/{id}/messages`, `/deliveries/poll`, `/deliveries/{livraison}/authorize`, `/deliveries/{livraison}/result` | Session de service |
| `/device/messages` | Session de l’appareil. `association.read`, `association.confirm`, `mandate.revoke` et lecture de son reçu. |
| `/device/rights` | Session de l’appareil. [Derniers droits publiés pour ce poste](../../contracts/macro-pilot/v2/macro-server/contract.md#droits-du-poste-publiés-auprès-de-connect), même après retrait. |
| `/device/deliveries` | Session de l’appareil. Enveloppe scellée. |

Un refus HTTP contient `{contract, code}`. Un refus de règle sur une route `messages`
est un message `error` avec le statut 200. Aucune route de ce préfixe n’administre le service.

## Règles appliquées

- **Usage unique.** Une offre crée une seule instance. La même confirmation relit le
  même reçu, même après expiration ou redémarrage. Toute autre reçoit
  `association_used`. Dix preuves refusées par l’espace ferment l’offre.
- **Secret du lien.** Le service ne le reçoit jamais. L’espace vérifie le HMAC.
- **Droits.** Le premier appareil reçoit tous les droits, sauf `invitations.manage`.
  Ensuite, seule l’instance publie les droits. Une génération antérieure est refusée.
- **Sessions de service.** Une heure. Une nouvelle génération du producteur ferme la
  précédente.
- **Livraisons.** Le service voit le routage, l’opération et la taille, pas le contenu.
  Chaque enveloppe est remise une seule fois, avec 60 secondes au plus et 32 en attente
  par instance. Un effet n’est autorisé que pour cinq secondes.
- **Révocation d’un mandat.** Elle est enregistrée même si le serveur est hors ligne.
  Son reçu devient `applied` seulement quand l’instance confirme la séquence.

## Retrait et reprise sur un autre serveur

Après `revoke-instance` ou `withdraw-account`, l’ancienne instance peut encore signer le sujet
`{account_id, instance_id, space_id, applied}` avec le domaine
`macro-server-1/instance-revocation-proof`. Elle lit son état avec `applied: false`,
ferme localement les départs, puis confirme avec `applied: true` sur un nouveau
défi. Un accusé sur une instance active reçoit un refus HTTP 409. SQLite conserve
la première date de révocation et celle du premier accusé. La migration depuis la
version 1 laisse les accusés à `null`.

La nouvelle instance envoie `{contract, former_instance_ids}` à `/recovery`. Le
service refuse un compte retiré et accepte jusqu’à 32 anciennes instances distinctes
du même compte. Une instance étrangère ou inconnue donne le même refus HTTP 404.
La réponse contient la génération et la date du reçu initial, puis les états dans
l’ordre demandé. Cette lecture ne renouvelle aucun droit.

Le [client Rust](../../src-tauri/crates/macro-server/src/connect/https/recovery.rs)
utilise ces [preuves HTTPS](../../dev/macro-server/relay/attestations.md#levée-de-la-retenue)
pour vérifier chaque ancienne instance susceptible de démarrer. La reprise reste
bloquée tant que l’une d’elles est active. Après révocation, il faut son accusé
ou 24 heures révolues entre `revoked_at` et `observed_at`, selon l’horloge du
service. Le délai écoulé ne crée aucun accusé.

### Preuve de remplacement

L’offre emploie le même défi et les mêmes champs que `/offers`. La machine
signe dans le domaine `macro-server-1/machine-replacement-offer-proof` avec
le sujet `{offer: sujet_initial, revoked_instance_id}`. Le relais vérifie
l’identité de la machine, sa clé, l’espace personnel et la révocation. Il
conserve le prédécesseur dans `offers.previous` et exige le même compte à
la confirmation, y compris après redémarrage. La clé privée du relais reste
hors de SQLite et distincte de TLS. Transmettre sa clé publique à l’administrateur
de l’hôte par un canal de confiance.

La nouvelle instance envoie `{contract, revoked_instance_id, nonce}` à
`/replacement`. Le relais relit la session active, le reçu, le prédécesseur
révoqué et le compte dans la même transaction. Il renvoie `{contract, signature}`.
La signature Ed25519 en base64url sans remplissage couvre le JSON canonique
de `{domain: "macro-server-1/instance-replacement", value}`, où `value` contient
`relay_origin`, `machine_id`, `space_id`, `account_id`, `revoked_instance_id`,
`instance_id` et le `nonce` à usage unique de l’hôte. L’espace ne transmet
à l’hôte que la signature. L’hôte reconstruit toutes les données à vérifier.

## Données conservées

SQLite garde les offres, instances, clés publiques, droits, reçus et révocations. Les
jetons d’offre et de service n’y figurent que par leur empreinte SHA-256. Les jetons
d’appareil, le secret du lien et les enveloppes n’y sont pas écrits.

La confirmation acceptée, avec son HMAC, reste dans la base pour servir une réponse
perdue. Elle est effacée au premier enregistrement d’offre ou démarrage qui suit
l’expiration.

Un redémarrage perd les défis et les échanges en cours. L’appareil reçoit alors
`unavailable` ou une connexion coupée, puis relit le reçu. Rien n’est rejoué.

La base est liée à ses deux origines et à un seul processus. Le fichier `.lock` voisin
peut rester après un arrêt : seul son verrou SQLite compte.

## Administration

Avec `MACRO_CONNECT_DATABASE`, sous le compte du service, même pendant qu’il tourne :

```sh
bun services/macro-connect/src/admin.ts instances
bun services/macro-connect/src/admin.ts revoke-instance <instance_id>
bun services/macro-connect/src/admin.ts withdraw-account <account_id>
```

**Ces deux dernières commandes sont définitives.** Une instance révoquée perd ses
sessions. Sa clé de signature reste utilisable uniquement pour le retrait.
Le retrait d’un compte bloque ses appareils et **révoque toutes ses instances**
dans la même transaction. Une association en cours pour ce compte est refusée.
Au démarrage, le service applique aussi cette règle aux comptes retirés par une
version antérieure.

### Raccorder la suppression d’un compte

**Cette confirmation déclenche le retrait et permet la purge après le délai de
conservation.** Les anciens retraits et la commande `withdraw-account` ne valent
jamais confirmation de suppression. La migration conserve cette distinction.
Sur demande explicite de l’instance, la [réponse de révocation](../../docs/macro-server/connect.md#attestation-de-suppression-du-compte)
indique la première date de confirmation reçue par Connect. L’accusé de retrait
confirme l’arrêt des travaux, sans prouver que les données ont déjà été purgées.

La révision `ca85c8d33` du service de comptes enregistre la tâche dans
la transaction `account.delete`. Elle exécute la commande jusqu’à confirmation et
reprend les tâches en attente au démarrage. Les suppressions antérieures à la mise
en service du raccordement ne laissent aucune tâche à retransmettre.

Sur un même hôte Linux, réserver un groupe aux deux services. **Tout membre qui
peut joindre ce socket peut confirmer une suppression définitive.** Conserver la
base et ses fichiers voisins dans un dossier privé du relais. Le service de comptes
n’a besoin d’aucun accès à la base, aux clés du relais ou à `admin.ts`.

- Préparer `/run/macro-connect` à chaque démarrage de l’hôte, propriétaire du relais,
  groupe partagé, mode `0750`. Ses parents doivent être de confiance. Le relais
  refuse un dossier accessible aux autres ou modifiable par le groupe.
- Lancer `main.ts` avec `MACRO_CONNECT_MODE=production`,
  `MACRO_CONNECT_DELETION_SOCKET=/run/macro-connect/deletion.sock` et les variables
  d’origine, de base et de statut du tableau de démarrage. Le relais crée le socket
  en `0660` avec le groupe du dossier. Après un arrêt brutal, il vérifie que l’ancien
  socket ne répond plus avant de le remplacer. Il vérifie la configuration du statut
  au démarrage et interroge la source à chaque renouvellement.
- Côté comptes, faire pointer `MACRO_CONNECT_DELETION_COMMAND` sur un exécutable
  dont seul le propriétaire peut modifier le contenu. Adapter les chemins absolus
  du programme suivant. Ne journaliser ni ses arguments ni sa sortie.

```sh
#!/bin/sh
exec /usr/local/bin/bun --no-env-file /opt/macro/services/macro-connect/src/deletion-client.ts /run/macro-connect/deletion.sock "$@"
```

Le client ne transmet que la confirmation au socket Unix. Cette écoute privée
est distincte du serveur TCP et doit rester hors du proxy. Le protocole local
accepte uniquement `POST /confirm-account-deletion` avec l’identifiant brut.
Le relais répond après validation de la transaction SQLite.

1. Enregistrer la suppression dans le service de comptes, avec la tâche de retrait.
2. Exécuter `confirm-account-deletion <account_id>` avec l’identifiant exact renvoyé par
   `/me`. Un identifiant inconnu est accepté et donne une liste `instances` vide.
3. Répéter la commande tant que son code n’est pas `0`. La répétition est sans effet
   et conserve les premières dates.
4. Le service de comptes termine sa tâche dès réception du reçu valide. Pour suivre
   séparément l’arrêt, l’opérateur peut relire les instances avec `admin.ts instances`
   jusqu’à ce que chaque `acknowledged_at` soit renseigné.

La sortie est une ligne JSON :

```json
{"account_id":"…","withdrawn_at":"…","instances":[{"instance_id":"…","revoked_at":"…","acknowledged_at":null}]}
```

`acknowledged_at` est la confirmation signée du serveur personnel. `null` signifie
qu’il n’a pas répondu : hors ligne, il peut encore honorer ses mandats pendant 24 heures
au plus après leur dernière validation.

**Ne jamais appeler cette commande après un 401, un 403, une expiration ou une panne.**
Ces réponses décrivent une session ou une indisponibilité, pas une suppression. Le service
n’en déduit lui-même aucun retrait.

## Limites

- **Service de comptes.** La [source de statut](#statut-du-compte-sans-desktop) et
  l’[appel au retrait](#raccorder-la-suppression-dun-compte) sont validés sur une branche locale. Sans source,
  les départs s’arrêtent 24 heures après l’association, même en ligne.
- **Transport de la commande.** Les tests locaux utilisent le vrai socket sous un seul
  compte Unix. La séparation effective entre deux comptes système reste à vérifier.
  Le socket ne relie pas deux machines.
- **Compte supprimé.** Avec une source, la suppression empêche le prochain
  renouvellement, demandé toutes les 30 minutes. Les départs déjà autorisés restent
  possibles jusqu’à 24 heures après la dernière validation si le serveur reste hors ligne.
  Le [retrait explicite](#raccorder-la-suppression-dun-compte) ferme les instances dès leur reconnexion après réception de la commande.
- **Un seul service.** Les associations, clés et révocations vivent dans cette base. Une
  origine ne doit avoir qu’une implémentation de `/pilot/v2/macro-server`.
- **Mandats.** Ils sont créés dans une publication scellée. `mandate.validate` accepte
  donc tout mandat non révoqué de l’instance.
- **Invitations.** La preuve de remplacement ne donne aucun droit sur un espace invité.
- **Débit.** Les quotas sont globaux, pas par adresse. Le proxy doit limiter le débit,
  car un jeton inconnu interroge aussi le service de comptes et les défis d’offre
  sont plafonnés à 1 024. Chaque `mandate.validate` recevable interroge la source de
  statut une fois, sans plafond par instance.
- **Un seul processus.** Les livraisons sont en mémoire.
- **Instance révoquée.** Macro Server l’apprend à la fin de son attente en cours, 25 secondes
  au plus, puis [se ferme et confirme](../../docs/macro-server/connect.md#retrait-confirmé-par-connect).
  Hors ligne, ses départs restent possibles tant que ses autorisations locales sont valides,
  24 heures au plus.
- **Hors périmètre.** Invitations, Macro AI et liste des appareils. Un propriétaire sans
  appareil autorisé [reprend la main depuis sa machine](../../docs/macro-server/desktop-session.md#reprendre-la-main-sans-autre-appareil).

## Vérifier

`openssl` est requis pour le certificat éphémère des tests.

```sh
bun test ./services/macro-connect/test/
bun node_modules/typescript/bin/tsc -p services/macro-connect/tsconfig.json --noEmit
```

[`deletion.test.ts`](test/deletion.test.ts) vérifie les permissions du socket Linux,
le refus des autres commandes, la perte du processus du relais après écriture
et la répétition de la commande après redémarrage. L’[essai entre services](#identité)
simule la perte du reçu et l’arrêt de l’instance, puis vérifie son accusé signé.

Les tests lancent le service en HTTPS sur un vrai fichier SQLite. Le
[parcours Desktop](test/desktop.test.ts) utilise le client de l’application et HPKE.
Son espace est un double en TypeScript, et son coffre est simulé.

[`renewal.test.ts`](test/renewal.test.ts) avance l’horloge de trois semaines sans aucune
session d’appareil, puis coupe la source et vérifie la limite de 24 heures à la
milliseconde. Il rétablit aussi un espace resté trois jours sans mandat ni validation. La source y est synthétique.

### Rapports quotidiens sans Desktop

Sous Linux, avec Bun, OpenSSL et Rust, lancer depuis la racine du dépôt

```sh
bun install --frozen-lockfile
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-server --lib renew_for_weeks_against_macro_connect -- --ignored
```

La [recette Rust](../../src-tauri/crates/macro-server/src/connect/https/tests/renewal.rs)
associe un espace au service HTTPS local. Elle publie le rapport et crée son
horaire quotidien par les API locales. Elle simule l’autorisation de livraison
initiale. Ensuite, seul le producteur Rust renouvelle le mandat et les droits
de l’espace auprès de Connect. Le test ne modifie aucune date en base.

- Sur trois semaines simulées, Connect interroge 42 fois la source de statut,
  sans aucune requête d’appareil. Le premier départ a lieu à la 37ᵉ heure.
  Le test relit 20 rapports réussis pour 20 échéances distinctes et repasse
  le planificateur à chaque échéance pour détecter les doublons.
- Quand la source tombe, les dates restent inchangées. Le test vérifie les
  conditions de départ à la milliseconde près autour de la limite de 24 h.
  À l’échéance suivante, 25 h après la dernière preuve, le planificateur
  refuse le départ avec `mandate_expired`.
- Un compte inactif ne rétablit aucun droit. Après réactivation et renouvellement,
  une session synthétique revient pour révoquer le mandat. Le producteur applique
  la révocation avant toute nouvelle consultation du statut. Le planificateur
  refuse le départ avec `mandate_revoked`, sans appel au modèle.
- L’espace reste ensuite sans mandat. Ses droits sont renouvelés pendant quatre jours,
  expirent sans source, restent expirés si le compte est inactif, puis reviennent
  avec un compte actif. Aucun départ n’est autorisé.

Le service, SQLite, le planificateur et le moteur sont réels. Les comptes,
la source de statut et le modèle sont synthétiques. Le test avance les horloges
applicatives ensemble et déclenche les passages du producteur et du planificateur
séparément. Il ne couvre ni la cadence réelle du service installé ni la publication
depuis Desktop. TLS conserve l’heure réelle.

### Avec le vrai Macro Server

[`service.sh`](../../dev/macro-server/system-test/service.sh) installe le paquet dans
une machine virtuelle Ubuntu 24.04 jetable et y lance ce service depuis ses sources.
Il faut KVM, Cargo, Bun et l’[image vérifiée](../../docs/macro-server/installation.md#recette-système-q4).

```sh
bun install --frozen-lockfile
bun dev/macro-server/build-package.mjs --output dist/macro-server
ONLY=connect bash dev/macro-server/system-test/service.sh dist/macro-server/macro-server_*.deb "$image"
```

| Partie | Dans cette recette |
| --- | --- |
| Macro Server | Paquet installé, hôte, unités systemd, HTTPS et HPKE du produit. |
| Macro Connect | `main.ts` et `admin.ts` dans leurs propres processus, avec SQLite sur disque. Le script refuse un banc contenant le relais de recette. |
| Desktop | Client natif, session, codes d’accès, Operate et publication de l’application. Le chiffrement vient du code Rust de Desktop. Tauri, le coffre et la fenêtre sont simulés. |
| Comptes | Synthétiques, derrière `GET /pilot/v1/me` en HTTPS. |
| Routage | Un [routeur local](../../dev/macro-server/system-test/connect-bench.ts) réunit les deux services sous une seule origine. |

| Situation | Observé |
| --- | --- |
| Association | Desktop perd la réponse, redémarre et retrouve le reçu. Une seule instance existe. |
| Échanges scellés | Lectures, `rights.set`, publication, lancement et rapport d’un modèle local. |
| Second appareil | Il lit l’inventaire. Le service refuse le droit qu’il n’a pas. |
| Service arrêté, puis tué | Macro Server se reconnecte avec le même processus et la même session. L’ancien reçu est relu. |
| Macro Server tué | Nouvelle session, mandat validé de nouveau, aucun départ répété. |
| Mandat révoqué, Macro Server arrêté | Le reçu reste `pending`, même après un `SIGKILL` du service. Il devient `applied` après la synchronisation, et le lancement est refusé. |
| Session d’appareil terminée | Cet appareil est déconnecté, l’autre continue. |
| Compte retiré pendant un travail | Macro Server ferme l’espace, coupe l’appel du modèle, confirme et se termine avec le code 78, sans commande locale. Desktop est refusé. |
| Nouveau démarrage après le retrait | Même date de confirmation, aucune session ouverte, espace toujours fermé. |
| Fichiers du service | Aucun jeton, secret du lien ou texte chiffré de l’essai. |

Le 25 décembre 2026, ces **83 contrôles** ont réussi sur ARM64, avec le paquet construit
depuis la révision qui ajoute la fermeture automatique. Le 24 décembre, la version
précédente de la recette avait passé 75 contrôles avec le paquet de `02c06dd17`.

**Non couvert :** le vrai service de comptes, un proxy de production, deux machines
distinctes, une révocation pendant une livraison en cours et le redémarrage de la machine
qui héberge le service.
