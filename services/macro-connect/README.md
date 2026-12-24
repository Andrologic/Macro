# Macro Connect pour les serveurs personnels

Socle local du service qui associe un serveur personnel à un compte et transmet
ses échanges avec Desktop. Il applique le
[contrat `macro-server-1`](../../contracts/macro-pilot/v2/macro-server/contract.md)
et les routes de [`connect.md`](../../docs/macro-server/connect.md#routes-proposées).
**Il n’est pas déployé** et n’a pas encore été essayé avec le producteur Rust.

| Fichier | Rôle |
| --- | --- |
| [`accounts.ts`](src/accounts.ts) | Identité de l’appareil, demandée au service de comptes. |
| [`service.ts`](src/service.ts) | Association, sessions, droits, révocations et livraisons. |
| [`store.ts`](src/store.ts) | SQLite, migrations et verrou du processus. |
| [`http.ts`](src/http.ts) | Routes, lecture des corps et codes HTTP. |
| [`config.ts`](src/config.ts), [`main.ts`](src/main.ts) | Configuration et démarrage. |
| [`admin.ts`](src/admin.ts) | Décisions locales de l’opérateur. |

Le [relais de recette](../../dev/macro-server/relay/README.md) reste un outil de
test. Le service ne l’importe pas, ce qu’un test vérifie.

## Lancer

Depuis la racine du dépôt, après `bun install --frozen-lockfile` :

```sh
bun services/macro-connect/src/main.ts
```

| Variable | Valeur |
| --- | --- |
| `MACRO_CONNECT_ORIGIN` | Obligatoire. Origine HTTPS publique, incluse dans chaque preuve signée. |
| `MACRO_CONNECT_ACCOUNT_ORIGIN` | Obligatoire. Origine HTTPS du service qui répond à `GET /pilot/v1/me`. |
| `MACRO_CONNECT_DATABASE` | Obligatoire. Chemin absolu de la base. Son dossier doit exister. |
| `MACRO_CONNECT_TLS_CERT`, `MACRO_CONNECT_TLS_KEY` | Fichiers PEM, toujours ensemble. Sans eux, l’écoute se limite à la boucle locale, derrière un proxy TLS. |
| `MACRO_CONNECT_ACCOUNT_CA` | Facultatif. Autorité PEM à la place de celles du système, pour le service de comptes. |
| `MACRO_CONNECT_HOST`, `MACRO_CONNECT_PORT` | `127.0.0.1` et `8787` par défaut. |

Desktop n’utilise qu’une origine. Un routeur doit donc envoyer `/pilot/v1/*` au
service de comptes et `/pilot/v2/macro-server*` à ce service. Son délai d’attente
doit dépasser 60 secondes.

## Identité

Le service ne crée aucun compte ni aucune session d’appareil. Pour chaque requête,
il présente le jeton Bearer de l’appareil à
[`GET /pilot/v1/me`](../../docs/macro-pilot/native-transport.md). Il en tire le
compte, la session et l’appareil, puis les compare au message.

- La réponse suit les schémas v1 et n’est jamais mise en cache.
- Un refus donne 401. Une panne ou une réponse inattendue donne 503, jamais un accès.
- La session est vérifiée de nouveau avant de créer l’instance, de remettre une
  livraison, d’autoriser un effet et de rendre une réponse.

Les comptes synthétiques n’existent que dans [`test/`](test/support.ts), derrière un
vrai serveur HTTPS séparé.

## Routes

Préfixe : `/pilot/v2/macro-server`. Tout est en `POST`, sauf la négociation.

| Route | Accès |
| --- | --- |
| `GET` sur le préfixe | Libre. `{contracts: ["macro-server-1"]}`, sans extension. |
| `/offers/challenges`, `/instances/{id}/sessions/challenges` | Libre |
| `/offers` | Preuves Ed25519 de la machine et de l’espace |
| `/offers/{id}/poll`, `/offers/{id}/decision` | Jeton de l’offre |
| `/instances/{id}/sessions` | Preuve Ed25519 de l’instance |
| `/instances/{id}/revocation/challenges` | Libre. Défi à usage unique de deux minutes. |
| `/instances/{id}/revocation` | Preuve Ed25519 de l’instance, même révoquée |
| `/instances/{id}/recovery` | Session de service de la nouvelle instance |
| `/instances/{id}/messages`, `/deliveries/poll`, `/deliveries/{livraison}/authorize`, `/deliveries/{livraison}/result` | Session de service |
| `/device/messages` | Session de l’appareil. `association.read`, `association.confirm`, `mandate.revoke` et lecture de son reçu. |
| `/device/deliveries` | Session de l’appareil. Enveloppe scellée. |

Un refus HTTP contient `{contract, code}`. Un refus de règle sur une route `messages`
est un message `error` avec le statut 200. Aucune route n’administre le service.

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

Après `revoke-instance`, l’ancienne instance peut encore signer le sujet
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
Le retrait d’un compte bloque ses appareils, la reprise et le renouvellement
de ses mandats.

## Limites

- **Droits de l’espace.** `macro-server-space-rights-1` n’est pas annoncée. `/me` ne
  permet pas de vérifier un compte quand ses appareils sont absents. Les départs hors
  ligne s’arrêtent donc 24 heures après l’association.
- **Compte supprimé.** Pour la même raison, une suppression n’est connue qu’au prochain
  appel d’un appareil. Utiliser `withdraw-account` pour arrêter les mandats.
- **Mandats.** Ils sont créés dans une publication scellée. `mandate.validate` accepte
  donc tout mandat non révoqué de l’instance.
- **Remplacement sur place.** Les routes `/machines/*` et les preuves transférables
  à l’hôte restent hors périmètre.
- **Débit.** Les quotas sont globaux, pas par adresse. Le proxy doit limiter le débit,
  car un jeton inconnu interroge aussi le service de comptes et les défis d’offre
  sont plafonnés à 1 024.
- **Un seul processus.** Les livraisons sont en mémoire.
- **Hors périmètre.** Invitations, Macro AI, liste des appareils et récupération d’un
  serveur dont le seul appareil est perdu.

## Vérifier

`openssl` est requis pour le certificat éphémère des tests.

```sh
bun test ./services/macro-connect/test/
bun node_modules/typescript/bin/tsc -p services/macro-connect/tsconfig.json --noEmit
```

Les tests lancent le service en HTTPS sur un vrai fichier SQLite. Le
[parcours Desktop](test/desktop.test.ts) utilise le client de l’application et HPKE.
Son espace est un double en TypeScript, et son coffre est simulé.
