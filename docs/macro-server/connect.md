# Producteur Connect de Macro Server

**Livrable C4, inactif.** Ce document décrit le module Rust
[`connect`](../../src-tauri/crates/macro-server/src/connect/mod.rs) et les
échanges à valider avec le relais. Le [contrat F3](../../contracts/macro-pilot/v2/macro-server/contract.md)
reste la référence des messages et des droits.

Aucune commande de `macro-server` n’utilise ce module. Il n’ouvre aucune
connexion et n’annonce aucune capacité. **Aucun relais n’a validé les routes,
les preuves et les durées ci-dessous.**

## État

| Partie | État |
| --- | --- |
| Forme des messages, empreintes, droits, reçus, mandats | Implémentés et comparés à tous les exemples F3. Seule `inspectMandateValidation`, exécutée par Connect, n’est pas reprise. |
| Lecture des capacités et des droits, `rights.set`, `operation.read` | Implémentés, avec un relais en mémoire dans les tests. |
| `rights.publish`, `mandate.sync`, `mandate.validate` | Implémentés côté instance, avec les mêmes limites. |
| Publication | Le [module de déploiement](../../src-tauri/crates/macro-server/src/deployment/mod.rs) reçoit les segments et enregistre la révision confirmée avec son reçu. Le producteur ne lui transmet encore aucune opération. |
| Association | Offre, preuve HMAC et contrôle de l’instance créée. Les échanges avec le relais ne sont pas implémentés. |
| Chiffrement HPKE | **Absent.** Interface `SealedSuite` sans implémentation. |
| Client HTTPS | **Absent.** Interface `RelayTransport` sans implémentation. |
| Stockage SQLite | Implémenté par [`SpaceInstanceStore`](../../src-tauri/crates/macro-server/src/connect/store.rs) sur la base de l’espace. Voir [Stockage](#stockage). |

Une capacité n’est annoncée que si le producteur l’implémente **et** si l’hôte
l’active. La liste activée est vide par défaut. Les capacités des agents sont
toutes annoncées comme indisponibles.

## Déploiement hors ligne

Le module I1 conserve les réceptions en cours dans `staging/publications/`.
Il accepte provisoirement quatre transferts simultanés par espace. Un transfert
expire après une heure sans progression ou après 24 heures au total. Ces bornes
techniques sont indépendantes des cinq déploiements autorisés par invité.

La confirmation inscrit la révision, le mandat initial et le reçu dans une
transaction unique. Elle ne lance rien. Une mise à jour conserve la suspension
et rattache à la version confirmée les seuls horaires explicitement liés au
déploiement. Un horaire sans lien ou lié à un déploiement retiré reste inchangé.
Un reçu déjà enregistré reste consultable après redémarrage, même si les
segments ont été purgés.

Les tests d’activation utilisent des besoins simulés. L’inspecteur Argentic
vérifie l’archive, les réglages et les entrées. Le plan reste bloqué tant que
l’hôte ne peut pas résoudre les modèles, les connexions et les permissions. Le raccordement au relais et la relecture des droits
avant chaque effet restent nécessaires.

## Routes proposées

Elles sont relatives à l’origine HTTPS configurée sur le serveur et commencent
par `/pilot/v2/macro-server`. Les routes v2 existantes ne changent pas.

| Méthode et route | Accès | Rôle |
| --- | --- | --- |
| `GET /` (préfixe seul) | Libre | `{contracts: ["macro-server-1"]}`. Une autre réponse arrête l’échange avant toute preuve. |
| `POST /offers/challenges` | Libre | Défi pour enregistrer une offre. |
| `POST /offers` | Preuves de la machine et de l’espace | Enregistrer l’offre et son empreinte. |
| `POST /instances/{id}/sessions/challenges` | Libre | Défi pour ouvrir une session de service. |
| `POST /instances/{id}/sessions` | Preuve de l’instance | Ouvrir la session. |
| `POST /instances/{id}/messages` | Session de service | `rights.publish`, `mandate.sync`, `mandate.validate`. |
| `POST /instances/{id}/deliveries/poll` | Session de service | 200 avec une livraison, ou 204 après 25 secondes. |
| `POST /instances/{id}/deliveries/{delivery}/authorize` | Session de service | `{contract, execute_before}`, juste avant un effet. |
| `POST /instances/{id}/deliveries/{delivery}/result` | Session de service | Réponse scellée, ou refus de la livraison. 204. |

Une livraison contient `contract`, `delivery_id`, `actor` et `message`. Le relais
déduit `actor` de la session de l’appareil. Le résultat vaut
`{outcome: "answered", contract, message}` ou `{outcome: "refused", contract, code}`.
Le second cas concerne une enveloppe à laquelle l’instance ne peut pas se fier.
Desktop ne doit pas lire ce code comme une réponse authentifiée.

Le client HTTPS vérifie le certificat, refuse les redirections et les proxys,
ne renvoie rien de lui-même et ne journalise ni corps ni jeton.

## Défi et preuves de possession

Le relais fournit `{contract, challenge_id, nonce, issued_at, expires_at}` :
256 bits aléatoires, deux minutes au plus, un seul usage. Le signataire construit
le reste à partir de son propre état. Il signe en Ed25519 les octets de
`canonicalJson({domain, value})`, où `value` contient `relay_origin`, `challenge`
et `subject`.

| Domaine (préfixe `macro-server-1/`) | Clé | `subject` |
| --- | --- | --- |
| `machine-offer-proof` | Machine | `association_id`, `offer_sha256`, `machine_id`, `space_id` |
| `space-offer-proof` | Signature de l’espace | Les mêmes champs |
| `service-session-proof` | Signature de l’instance | `account_id`, `instance_id`, `space_id`, `producer_generation` |

Pour `machine.sign`, l’hôte (C2) reçoit le défi et le sujet typés, jamais des
octets à signer. Il compare le `machine_id` et l’espace appelant à son état avant
de signer. I2 ajoutera un domaine pour l’autorisation d’inviter.

La clé de chiffrement est couverte par l’empreinte de l’offre. Sa possession
n’est démontrée qu’à la première enveloppe HPKE ouverte.

## Session de service

Le relais répond avec `contract`, `account_id`, `instance_id`,
`producer_generation`, `session_token`, `issued_at` et `expires_at`.

- Le jeton contient 256 bits et vaut une heure au plus, comptée depuis l’envoi
  de la demande. Il est renouvelé cinq minutes avant la fin.
- Il ne sert qu’à cette instance. Il ne donne ni droit d’utilisateur, ni accès à
  Macro AI. Il ne remplace pas une session d’appareil.
- Une nouvelle `producer_generation` ferme la session précédente.
- Après un 401, le producteur prouve de nouveau sa clé.

## Secret d’association

La clé HMAC est le texte ASCII du secret tel qu’il figure dans le lien, soit
43 caractères base64url, et non les 32 octets décodés. L’exemple F3 utilise aussi
le texte. **C6 doit appliquer la même règle.** L’offre est fermée après dix preuves
incorrectes. Elle reste en mémoire : un redémarrage impose d’en créer une autre.

## Rythme

Lire les révocations à chaque reconnexion, puis toutes les 30 secondes. Un
mandat n’est renouvelé qu’après une lecture complète. L’appelant espace les
nouvelles tentatives après une erreur.

## Stockage

`SpaceInstanceStore::open(espace, origine, association)` utilise la base ouverte
par `SpaceStore` et garde le verrou de l’espace. La
[migration 57](../../src-tauri/src/db/migrations/057_server_connect.sql), commune
avec Desktop, ajoute quatre tables que Desktop laisse vides.

| Table | Contenu |
| --- | --- |
| `server_devices` | Droits, clé de chiffrement et génération de chaque appareil. `published_generation` indique la dernière génération confirmée par Connect. |
| `server_connect_receipts` | Reçus F3 complets, par instance et `operation_id`. |
| `server_revocations` | Toutes les révocations lues. La plus grande séquence est la dernière appliquée. |
| `server_mandates` | Dernière validation et révocation de chaque mandat. |

- **Portée.** Chaque transaction vérifie l’espace, l’origine du relais, le compte et
  l’instance dans `server_space`. Elle échoue avec `hold = 'restore'` ou après une
  nouvelle association. Une nouvelle instance n’hérite d’aucune ligne.
- **Droits.** Le reçu est relu en premier, puis les générations de l’acteur et de
  la cible. Les droits, le reçu et la publication en attente sont écrits ensemble.
  Une révocation garde la ligne et sa génération, mais efface la clé.
- **Publication en attente.** Seule la dernière génération est transmise, les
  révocations d’abord. Une confirmation tardive n’efface pas une génération plus
  récente.
- **Révocations.** Une page est appliquée entièrement ou pas du tout. Un trou dans
  la séquence est refusé. Une révocation passe aussi `server_deployments.mandate` à
  `revoked`, sauf si un autre mandat non révoqué couvre la révision active du
  déploiement. Une nouvelle autorisation après révocation locale clôt l’ancien
  mandat dans la transaction de confirmation. Un mandat
  révoqué avant son enregistrement ne peut plus être enregistré comme actif.
- **Renouvellement.** Il exige le mandat exact lu par l’appelant et une séquence
  inchangée.

Les reçus F3 restent séparés de `server_operations`, qui suit les opérations
internes avec d’autres états. Après un échec de validation, l’appelant ne connaît
pas le résultat : il doit relire le reçu.

La confirmation de publication inscrit le mandat dans `server_mandates` avec
la révision et le reçu local. Le planificateur y relit la dernière validation.
Lors du passage de la version 56 à la version 57, la migration reprend le
mandat actif de la révision courante uniquement si son identité et sa portée
correspondent à l’espace associé. La date d’expiration reste inchangée.
Une restauration révoque les mandats et retire les droits et clés des appareils
avant toute réassociation.

**Reste à raccorder.** Aucune fonction n’écrit encore l’association dans
`server_space`, ni les droits du premier appareil. Les tests
créent ces lignes directement. Sans elles, le stockage ne s’ouvre pas ou refuse
tout appareil.

## Demandes aux autres missions

- **Association (C4, avec C2).** Écrire dans une même transaction l’association, son
  reçu, le premier appareil et sa clé. L’association doit correspondre à celle que
  l’hôte a confirmée.
- **F1.** Choisir une bibliothèque HPKE auditée. Aucune n’est verrouillée. `ring`
  fournit les primitives, mais pas HPKE, et ne conserve pas de clé X25519.
- **C2.** Faire signer le défi typé par le service de l’hôte.

## À décider avec le relais

1. Routes, codes HTTP et format du refus d’une enveloppe.
2. Transmission de `association.confirm` à l’espace avant la création de l’instance,
   puis de son reçu. Une session limitée à l’offre semble nécessaire.
3. Durées du défi et de la session, limites de débit des routes libres.
4. Fermeture de l’ancienne session quand la génération change.
5. Contrôle de `actor`, des droits publiés et de `execute_before` à chaque effet.

## Vérification

```bash
cargo test --manifest-path src-tauri/Cargo.toml --locked -p macro-server --test connect
```

Les doubles de test n’effectuent aucun chiffrement ni appel réseau. Ils vérifient
l’ordre des contrôles, l’absence de second effet et la reprise des reçus. Les tests
du stockage utilisent la vraie base d’un espace synthétique, sous Linux. Ils la
rouvrent dans le même processus et ne simulent pas de coupure de courant.
