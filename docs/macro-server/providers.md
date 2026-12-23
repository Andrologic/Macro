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
cette destination. Une clé renouvelée est acceptée. Une révocation prend effet à
la lecture suivante.

| Situation | Code |
| --- | --- |
| Fournisseur, destination, modèle ou effort modifié | `plan_changed` |
| Connexion absente, révoquée ou liée à une autre destination | `CONNECTION_REAUTH_REQUIRED` |
| Clé remplacée pendant la lecture | `GENERATION_CONFLICT` |
| Coffre illisible | `VAULT_UNAVAILABLE` |

La valeur rendue est effacée de la mémoire à sa libération. Le module ne l’écrit
ni dans une variable d’environnement, ni dans un journal, ni dans un fichier.

## Accès depuis Argentic

`ArgenticAdapter030::with_credentials` reçoit une implémentation de
`ProviderCredentials030`. Au lancement, à la restauration d’une session et
pour la revue, Argentic lui transmet le nom complet du modèle, variante
comprise, et l’URL finale de la requête. Argentic valide le transport et
refuse toute configuration qui combine cette source avec `apiKeyEnv`.

La source compare l’URL au chemin du protocole approuvé. Elle relit la
déclaration avant et après l’accès au coffre. Un changement de protocole ou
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

## Limites

- Le choix par défaut est conservé. L’[inspecteur](engine.md) exige encore
  un nom de modèle explicite dans la version. Une version qui laisse ce
  choix à l’hôte reste bloquée avant la publication.
- Aucun parcours ne crée encore la connexion d’un fournisseur, et le service
  n’appelle pas encore `PersonalModels::restore`.
- Argentic ne suit pas les redirections, mais ne contrôle pas l’adresse IP obtenue
  par DNS. Il suit aussi les variables de proxy du processus. Le service
  devra démarrer sans ces variables et limiter ses connexions sortantes.
- Une version sans aucun modèle est également refusée : Argentic exige au moins un
  fournisseur dans sa configuration.
- Les [tests du coffre](../../src-tauri/crates/macro-server/tests/providers.rs)
  et [de la source](../../src-tauri/crates/macro-server/src/connections/access/tests.rs)
  utilisent des clés fictives. Ils vérifient la rotation, les destinations,
  la persistance et la qualification des modèles sans appeler de service tiers.
