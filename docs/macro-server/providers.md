# Fournisseurs personnels

La branche d’intégration locale utilise une révision non publiée d’Argentic.
Le serveur personnel peut y fournir une clé depuis le coffre, sans la placer
dans l’environnement. La révision publique précédente (`ed2ee6f`) ne fournit
pas cette interface. Une installation depuis les seuls dépôts publics devra
attendre que la révision épinglée soit disponible.

Le [catalogue](engine.md#catalogue-des-fournisseurs-personnels) décide des
modèles proposés à une version. Cette page décrit l’accès au modèle lui-même,
dans [`connections::access`](../../src-tauri/crates/macro-server/src/connections/access.rs).

## Interface

`PersonalModels` implémente `ModelAccess`, que `Launches` reçoit à son ouverture.

| Élément | Rôle |
| --- | --- |
| `PersonalProvider` | `ProviderDeclaration` et protocole : `ChatCompletions`, `AnthropicMessages` ou `OpenAiResponses`. Aucun secret. |
| `PersonalModels::new(store, kind, providers)` | Refuse un espace invité (`provider_forbidden`) et une déclaration inexacte (`validation_failed`). `kind` vient de la politique de l’hôte. |
| `declare(providers)` | Remplace les déclarations. Un refus conserve les précédentes. |
| `key(approved)` | Lit dans le coffre la clé d’un modèle approuvé, pour sa seule destination. |
| `declarations()` | Déclarations actuelles, relues par `Launches` à l’admission. |
| `default_model()` | Nom complet du modèle par défaut actuel, relu de la même façon. |
| `apply(settings)` | Remplace ensemble les déclarations et le modèle par défaut par des réglages enregistrés, sans redémarrage. |
| `adapter(approved)` | Vérifie les modèles approuvés et crée un adaptateur limité à ces modèles, sans lire les clés. |

### Déclaration

Argentic envoie au fournisseur la fin du nom du modèle. Chaque nom doit donc être
`<préfixe>/<model_id>`, avec une `#variante` facultative. Un préfixe appartient à
un seul fournisseur. Sans cette règle, l’appel pourrait viser un autre modèle ou
une autre adresse que ceux du plan.

La destination est l’adresse de base. Argentic y ajoute `chat/completions`,
`v1/messages` ou `responses` selon le protocole. Pour `AnthropicMessages`, elle ne
doit donc pas se terminer par `/v1`.

Un effort déclaré doit figurer dans le catalogue d’Argentic. Pour
`ChatCompletions`, ce catalogue est choisi d’après le préfixe : un préfixe inconnu
n’accepte aucun effort.

### Lecture de la clé

`key` compare le fournisseur, le modèle, l’effort et la destination approuvés à la
déclaration actuelle. Il exige une connexion de classe `model`, active et liée à
cette destination. La génération de la connexion et sa clé sont lues sous le
même verrou du coffre. Un renouvellement déjà engagé se termine avant cette
lecture. Une révocation prend effet à la lecture suivante.

| Situation | Code |
| --- | --- |
| Fournisseur, destination, modèle ou effort modifié | `plan_changed` |
| Connexion absente, révoquée ou liée à une autre destination | `CONNECTION_REAUTH_REQUIRED` |
| Coffre illisible | `VAULT_UNAVAILABLE` |

Une lecture qui exige explicitement une génération antérieure reste refusée
avec `GENERATION_CONFLICT`. Le catalogue vérifie toujours la génération du
modèle approuvé dans la transaction de départ.

La valeur rendue est effacée de la mémoire à sa libération. Le module ne l’écrit
ni dans une variable d’environnement, ni dans un journal, ni dans un fichier.

## Accès depuis Argentic

`ArgenticAdapter030::with_credentials` reçoit une implémentation de
`ProviderCredentials030`. Au lancement, à la restauration d’une session et
pour la revue, Argentic lui transmet le nom complet du modèle, variante
comprise, et l’URL finale de la requête. Argentic valide le transport et
refuse toute configuration qui combine cette source avec `apiKeyEnv`.

La source compare l’URL au chemin du protocole approuvé. Elle relit la
déclaration avant et après l’accès au coffre. Pour une destination publique,
elle résout d’abord le nom et refuse la clé si une seule des adresses est
privée, locale ou réservée. Un changement de protocole ou
de connexion oblige à reconstruire l’adaptateur. Une clé manquante, vide ou
illisible empêche la requête. Aucun fournisseur de remplacement n’est choisi.

L’empreinte de configuration distingue le mode d’authentification sans
inclure la clé. Le contrôle distinct de la clé associée au point de reprise
reste actif. Les chaînes temporaires transmises par la source sont effacées
à leur libération. Le filtrage des sorties reste celui d’Argentic.

## Redémarrage

`PersonalSettings::save` enregistre ensemble les déclarations validées par
l’hôte et le nom complet du modèle par défaut dans la table `app_settings`
de l’espace. Les clés restent dans le coffre. Deux modifications concurrentes
de la même génération ne peuvent pas s’écraser. Un catalogue vide n’a aucun
modèle par défaut.

`PersonalModels::restore` relit ces réglages et vérifie leur cohérence.
Une configuration illisible provoque un refus. Le choix du propriétaire
reste enregistré si la connexion est révoquée. Aucun autre modèle ne prend
sa place. Les invités ne peuvent ni lire ni modifier ces réglages.

## Modèle par défaut

AgSDL 0.5.0 permet d’omettre `model` ou `model.name`. Argentic utilise alors le
`defaultModel` de sa configuration. L’archive publiée n’est jamais modifiée.

1. **Plan.** `ProviderCatalog::with_default_model` transmet le choix du
   propriétaire à l’inspecteur. Le plan montre le fournisseur, le modèle et la
   destination retenus pour chaque agent sans nom de modèle. L’utilisateur
   les approuve comme ceux d’un modèle explicite.
2. **Révision.** Le nom complet approuvé est conservé avec la révision, hors du
   plan, car le contrat n’a pas de champ pour lui.
3. **Départ.** Le lanceur compare ce nom au choix actuel avant la préparation,
   puis dans la transaction du départ. Argentic ne reçoit ce modèle comme
   valeur par défaut que si un agent en a besoin.

| Situation | Effet |
| --- | --- |
| Modèle explicite indisponible | `model_unavailable`. Le choix par défaut ne le remplace pas. |
| Aucun choix, connexion révoquée ou effort non pris en charge | `model_unavailable` |
| Choix modifié après l’approbation, même vers un autre nom du même modèle | `plan_changed`. Préparer et confirmer un nouveau plan. |
| Choix portant une `#variante` | `model_unavailable`. Le plan ne peut pas montrer la variante. |

Les versions dont tous les agents nomment leur modèle ne dépendent pas de ce choix.
Une exécution déjà admise garde le modèle approuvé.

## Limites

- `Publications` garde l’inspecteur reçu à son ouverture. Après `apply`, l’hôte
  doit le rouvrir avec un nouveau catalogue. Sinon, un plan peut encore
  montrer l’ancien choix. Son lancement est alors refusé.
- Le plan ne signale pas qu’un modèle vient du choix par défaut, ni l’effort
  qu’Argentic applique quand la version n’en précise aucun.
- La [reprise de l’espace](connect.md#reprise-dun-espace-personnel) appelle
  `PersonalModels::restore`. Le module de [configuration personnelle](providers-setup.md)
  permet de créer une connexion, de renouveler sa clé et de la révoquer.
  Il reste à l’exposer à l’utilisateur et à activer le service continu dans le paquet.
- L’unité systemd de chaque espace retire `HTTP_PROXY`, `HTTPS_PROXY`,
  `ALL_PROXY`, `NO_PROXY` et leurs variantes en minuscules de l’environnement.
  Les lancements directs hors systemd ne bénéficient pas de ce réglage.
  Argentic ne suit pas les redirections.
- Le contrôle des adresses a lieu à l’ouverture de chaque session du modèle.
  Argentic résout ensuite le nom lui-même : un DNS qui change de réponse entre
  les deux n’est pas arrêté. Il faudrait qu’Argentic accepte des adresses fixées,
  comme pour MCP. Le refus apparaît comme une clé indisponible, sans motif propre.
  Un DNS qui traduit les noms publics en adresses réservées (VPN, NAT64) est refusé.
- Si le flux personnel ne fait appel à aucun agent et que tous ses appels sont
  qualifiés, le serveur ne configure ni fournisseur ni adaptateur de modèle.
  Une étape qui fait appel à un agent exige toujours un modèle disponible.
- Les [tests du coffre](../../src-tauri/crates/macro-server/tests/providers.rs)
  et [de la source](../../src-tauri/crates/macro-server/src/connections/access/tests.rs)
  utilisent des clés fictives. Ils vérifient la rotation, les destinations,
  la persistance et la qualification des modèles sans appeler de service tiers.

## Recette sur sept jours

La [recette de deux fournisseurs](../../dev/macro-server/providers-live/README.md)
vérifie le modèle par défaut, le choix explicite d’un autre modèle, la reprise
des réglages après redémarrage et la lecture des rapports quotidiens au retour
de l’appareil. Elle propose une simulation locale et un essai facultatif avec
deux services de test gratuits. L’horloge et les réponses de l’autorité Connect
restent contrôlées dans les deux cas.
