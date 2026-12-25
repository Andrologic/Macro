# Services MCP personnels en lecture

Une version publiée dans un espace personnel peut lire des données avec un
service MCP HTTP. Le propriétaire déclare l’adresse et la liste exacte des outils
qui ne font que lire. Aucun autre outil n’est utilisable, même avec un accord.

Le code se trouve dans [`connections::mcp`](../../src-tauri/crates/macro-server/src/connections/mcp.rs)
et [`connections::mcp::run`](../../src-tauri/crates/macro-server/src/connections/mcp/run.rs).
Le service installé l’emploie à la publication et à chaque départ. Il relit les
déclarations à chaque fois : une connexion ajoutée depuis un appareil sert sans
redémarrage.

## Déclarer un service

La [déclaration](spaces.md#déclarations-mcp-personnelles) `McpServer` reste dans
SQLite, sans le secret. Deux champs décident de l’accès d’une version.

| Champ | Règle |
| --- | --- |
| `origin` | `McpServer::origin_of(source)`, soit `<library_id>/<system_id>` de la publication. Le nom d’un système importé ne suffit donc pas. Il fait partie de la liaison du secret. |
| `read-tools` | Noms exacts, sans motif. Une déclaration antérieure, sans ce champ, n’autorise aucun outil. Le modifier ne demande pas de ressaisir le secret. |

La liste relève de la responsabilité du propriétaire. L’annotation `readOnlyHint`
publiée par le service n’est pas une preuve et n’accorde rien. Le serveur ne peut
pas vérifier ce que fait réellement un outil distant.

## Ce qu’une version peut demander

```json
{
  "mcpServers": ["orders"],
  "permissions": {
    "preset": "read-only",
    "rules": [{ "action": "mcp", "match": "orders/read-orders", "effect": "allow" }]
  }
}
```

| Besoin | Résultat |
| --- | --- |
| Règle `allow` sur un outil déclaré | Accepté, y compris pour un départ programmé |
| Règle `ask` sur un outil déclaré | Accepté si l’hôte présente les décisions. Chaque appel attend une personne. `reviewer` peut valoir `person`, jamais `model`. |
| Outil absent de `read-tools` | `capability_forbidden`, même avec `ask` |
| Motif `*`, règle sans outil, `deny`, serveur sans règle | `capability_unavailable` |
| Étape `call` vers un service MCP | `capability_unavailable`, voir les [limites d’Argentic](#limites-dargentic) |
| Protocole `modern` seul | `capability_unavailable` |
| Origine, adresse ou nom de secret différents, plusieurs secrets | `connection_missing` |
| Aucun secret demandé, service déclaré [sans clé](#service-sans-clé) | Accepté |
| Plusieurs connexions possibles et aucun choix valable | `connection_ambiguous` |
| Espace invité | Refusé avant toute lecture |

Le plan contient une connexion `mcpServers/<id>` et, pour chaque agent, une
permission `remote_mcp` vers la destination. L’utilisateur choisit la connexion
dans la configuration. L’hôte doit qualifier `remote_mcp`. Le contrat ne prévoit
pas de champ pour les noms d’outils : ils sont fixés par l’archive, dont
l’empreinte figure dans le plan, et bornés par la déclaration.

### Service sans clé

Une version qui ne demande aucun secret peut lire un service public. La déclaration porte
`delivery: none` et aucun nom de secret. Macro n’envoie alors aucun en-tête
d’authentification. La connexion se choisit, se révoque et se vérifie comme les autres, et
la liste `read-tools` reste obligatoire. Son entrée du coffre ne contient qu’un marqueur, jamais
envoyé. Un service qui demande une clé répond par un refus au premier appel : corriger
la version pour qu’elle nomme son secret.

### Compte de l’utilisateur

Une version qui demande **un secret** peut recevoir, à la place d’une clé, l’accès accordé par
le compte de la personne (`delivery: account`, OAuth 2.1 avec PKCE).
[`account`](../../src-tauri/crates/macro-server/src/connections/mcp/account.rs) fait tous les
échanges depuis le serveur.

1. Desktop ouvre une adresse de retour aléatoire sur sa boucle locale et l’envoie avec
   `connections.authorize`. Rien n’est enregistré.
2. Le serveur appelle le service sans identité, lit sa réponse 401, ses métadonnées et celles de
   son serveur de connexion, puis s’y enregistre comme client public.
3. Desktop ouvre la page dans le navigateur et transmet ce qui en revient, sans l’interpréter,
   avec `connections.add`. Le serveur vérifie `state`, l’émetteur et la durée de dix minutes,
   puis échange le code et met les jetons au coffre.
4. Le serveur renouvelle le jeton cinq minutes avant sa fin, même sans Desktop. Un jeton de
   moins de dix minutes est renouvelé à la moitié de sa durée. Le serveur remet seulement le
   jeton d’accès à Argentic, en `Bearer`.

| Règle | Effet |
| --- | --- |
| Adresses | HTTPS public, sans redirection, pour le service, la connexion, l’enregistrement et les jetons |
| Droits demandés | Ceux que nomme la réponse 401 du service. Sans précision, Macro n’en demande aucun et le service applique ses valeurs par défaut. `read-tools` limite toujours les outils. |
| Accès renouvelable | Si le service nomme des droits et que son serveur de connexion annonce `offline_access`, Macro l’ajoute et demande un accord explicite (`prompt=consent`). |
| Révocation dans Desktop | Le jeton n’est plus remis ni renouvelé. Macro n’appelle pas la révocation du service : retirer aussi l’accès dans le compte. |
| Accès terminé par le service | `reauth_required`. Les départs suivants sont refusés jusqu’à une nouvelle autorisation. |
| Connexion momentanément injoignable | Le jeton encore valable reste utilisé jusqu’à sa fin. |

**Dépendances externes.** Le service doit publier ses métadonnées (RFC 9728 et RFC 8414),
accepter PKCE `S256` et l’enregistrement dynamique d’un client sans secret. Un service qui exige
une application créée à la main est refusé, comme GitHub. Il faut alors une clé.
Le [banc facultatif](../../dev/macro-server/mcp-live/README.md) exerce le flux complet avec une
autorité indépendante locale. Pour de vrais services, il lit seulement les métadonnées : aucun
compte réel n’a été autorisé.

**Limites.** Un jeton qui expire pendant une session n’est pas remplacé avant la session suivante.
Si le serveur s’arrête entre le renouvellement par le service et l’écriture au coffre, un service
qui change ses jetons à chaque usage demande une nouvelle autorisation. Une version sans secret
déclaré ne peut pas utiliser un compte : Argentic ne transmet un en-tête que pour un secret nommé.
Si le service ne nomme aucun droit, son serveur de connexion peut ne donner aucun jeton de
renouvellement. L’accès s’arrête alors à la fin du premier jeton.

### Serveur local

Un serveur MCP fourni dans l’archive suit les règles des
[scripts approuvés](engine.md#serveur-mcp-intégré), pas celles de cette page. Un service HTTP
du réseau local reste refusé : l’accord `local_network` ne couvre que l’adresse d’un modèle.

## Au lancement et pendant l’exécution

1. L’inspecteur relit la version et les déclarations. Le résultat doit être celui
   du plan confirmé.
2. Le secret doit se déchiffrer. Rien n’est encore envoyé au service.
3. La transaction du départ relit la déclaration, la connexion et la capacité.
4. Le moteur reçoit un plafond `read-only`, complété par les seuls outils nommés et
   par les autres accès du plan, dont l’[écriture dans le dossier
   privé](engine.md#écriture-dans-le-dossier-privé). Le réseau reste interdit.
5. À chaque session, Argentic résout l’adresse. L’hôte refuse une autre URL ou
   une seule adresse non publique. Il n’y a ni redirection ni proxy.
6. Avant chaque appel, puis avant de remettre la réponse au modèle, l’hôte relit
   la déclaration et la connexion.

| Changement | Effet |
| --- | --- |
| Secret renouvelé après confirmation | Le déploiement reste valable. La session suivante utilise la nouvelle valeur. |
| Secret renouvelé entre le plan et sa confirmation | `plan_changed`, comme auparavant |
| Connexion révoquée avant le départ | `CONNECTION_REAUTH_REQUIRED` |
| Outil retiré de la déclaration avant le départ | `capability_forbidden` ou `plan_changed` |
| Révocation ou retrait pendant l’exécution | L’outil n’est plus appelé. Le reste de l’exécution continue. |

Une révocation ne rappelle pas une requête déjà remise au réseau. Les limites de
temps et de taille des appels sont celles d’Argentic, dont 60 secondes par outil.

## Limites d’Argentic

La révision épinglée `eda18da2` est locale et doit être disponible pour compiler Macro.

- **Appels directs.** `require_current_call_policy` exige que le plafond de l’hôte
  et celui du projet soient exactement `workspace`, avec un projet inscriptible.
  Ouvrir ce plafond donnerait un droit d’écriture à toute l’exécution. Les étapes
  `call` restent donc refusées. L’essai
  `a_direct_call_needs_more_than_the_read_only_policy` montre qu’avec notre
  politique, Argentic n’envoie aucune requête.
- **Questions d’un service.** Un outil autorisé peut poser une question
  `elicitation/create` à un seul champ texte pendant son appel. Le serveur
  expose la question dans l’inventaire et traite la réponse via `SpaceControls`.
  La durée de l’appel HTTP continue de s’écouler pendant l’attente. Une rupture
  ne permet pas de reprendre la question. Le [test de publication](../../src-tauri/crates/macro-server/tests/deployment/mcp.rs)
  vérifie que le service reçoit une seule réponse même si le client répète
  la commande après perte du reçu.
- **Protocole.** Les sessions s’ouvrent avec `initialize`. Un service limité à
  `server/discover` ne peut pas être appelé.
- **Secret.** `with_mcp_secrets` est synchrone et prend une `String` qu’Argentic
  n’efface pas de la mémoire. Le service n’a qu’un fil et ne peut pas y attendre
  le coffre. Chaque contrôle des permissions prépare donc le secret pour les
  sessions suivantes. L’hôte en garde une copie en mémoire, effacée avec
  l’exécution, et ne la remet plus dès qu’une révocation est demandée.
- **Catalogue.** L’hôte ne voit pas la liste d’outils lue par Argentic. Il ne peut
  ni comparer les annotations ni détecter un outil dont le service a changé le
  comportement sans changer le nom.

Le détail des arguments d’un appel `ask` n’est pas transmis par le contrat
Connect. La personne voit le service et l’outil. C’est une autre raison de ne pas
proposer d’outil d’écriture à ce stade.

## Vérifications

```sh
cd src-tauri
cargo test -p macro-server --lib -- mcp inspector
cargo test -p macro-server --test deployment mcp::
```

Les [scénarios](../../src-tauri/crates/macro-server/tests/deployment/mcp.rs)
utilisent la publication, le coffre, SQLite, le moteur et le transport TLS réels.
Le fournisseur de modèles et le service MCP sont fictifs. Une bibliothèque
chargée par les seuls essais fait passer la boucle locale pour une adresse
publique. Aucun paquet installé et aucun relais Connect n’ont été utilisés.

Le [banc `mcp-live`](../../dev/macro-server/mcp-live/README.md) complète ces essais, sur
demande, avec des services publics de documentation, le serveur MCP de référence et une
autorité OAuth indépendante. Il précise ce que prouve chaque partie.
