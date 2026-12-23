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
| Lecture des capacités et des droits, `rights.set`, `operation.read` | Implémentés, avec un stockage et un relais en mémoire dans les tests. |
| `rights.publish`, `mandate.sync`, `mandate.validate` | Implémentés côté instance, avec les mêmes limites. |
| Publication | Le [module de déploiement](../../src-tauri/crates/macro-server/src/deployment/mod.rs) reçoit les segments et enregistre la révision confirmée avec son reçu. Le producteur ne lui transmet encore aucune opération. |
| Association | Offre, preuve HMAC et contrôle de l’instance créée. Les échanges avec le relais ne sont pas implémentés. |
| Chiffrement HPKE | **Absent.** Interface `SealedSuite` sans implémentation. |
| Client HTTPS | **Absent.** Interface `RelayTransport` sans implémentation. |
| Stockage SQLite | **Absent.** Interface `InstanceStore` à implémenter avec C3. |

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
et rattache l’horaire existant à la version confirmée. Un reçu déjà enregistré
reste consultable après redémarrage, même si les segments ont été purgés.

Les tests d’activation utilisent des besoins simulés. L’inspecteur Argentic
vérifie l’archive et refuse les historiques. Même une archive valide reste
bloquée tant que les réglages, les entrées et les besoins réels du système
ne sont pas vérifiables. Le raccordement au relais et la relecture des droits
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

## Demandes aux autres missions

- **C3.** Le schéma de [l’espace](spaces.md#tables-ajoutées-à-macrodb) ne contient
  pas encore les droits et la clé de chaque appareil, les droits à transmettre
  à Connect, la séquence de révocation ni les mandats. `server_operations`
  nomme ses états `accepted`, `succeeded` et `failed`. Les reçus F3 utilisent
  `pending`, `applied` et `rejected`. `commit_rights` doit revérifier le reçu et
  les deux générations, puis tout écrire dans une même transaction.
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
l’ordre des contrôles, l’absence de second effet et la reprise des reçus.
