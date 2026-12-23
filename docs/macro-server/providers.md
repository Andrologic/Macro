# Fournisseurs personnels

**État.** Les déclarations, le coffre et la configuration d’Argentic sont
raccordés. Aucun modèle ne peut encore être appelé : la révision d’Argentic
utilisée (`ed2ee6f`) ne peut pas recevoir une clé depuis le coffre. Tout départ
qui passe les autres contrôles est refusé avant la création de l’exécution.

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
| `adapter(approved)` | Vérifie les modèles approuvés et la configuration, puis refuse avec `capability_unavailable`, pointeur `modelCredential`. |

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
En production, rien n’appelle encore `key` : c’est la source prévue pour
l’interface décrite ci-dessous.

## Prérequis Argentic

`ModelAccess::adapter` rend un `ArgenticAdapter030`. Son seul constructeur,
`ArgenticAdapter030::new(ArgenticConfig030)`, n’accepte une clé que par
`apiKeyEnv`, le nom d’une variable. `ArgenticConfig030::provider` lit cette variable avec
`std::env::var` au début et à la reprise d’une session, et pour un modèle relecteur.
Le serveur n’utilise pas ce champ, car une variable est commune à tout le
processus et peut être transmise à ses enfants.

Argentic doit fournir une source de clés donnée à la construction. Les noms sont
indicatifs :

```rust,ignore
pub trait ProviderCredentials: Send + Sync {
    /// `provider` est le préfixe du modèle, `endpoint` l’adresse réellement appelée.
    fn credential<'a>(&'a self, provider: &'a str, model: &'a str, endpoint: &'a Url)
        -> BoxFuture<'a, Result<Zeroizing<String>>>;
}

impl ArgenticAdapter030 {
    pub fn with_credentials(config: ArgenticConfig030, source: Arc<dyn ProviderCredentials>)
        -> Result<Self>;
}
```

Comportement nécessaire :

1. Appeler la source partout où `apiKeyEnv` est lu aujourd’hui, donc après
   l’admission. L’appel est asynchrone, car le coffre et SQLite le sont.
2. Arrêter la session sans requête si la source refuse. Ne jamais continuer sans clé.
3. Appliquer `validate_credential_endpoint` à chaque fournisseur qui utilise la
   source, comme avec `apiKeyEnv`.
4. Conserver le filtrage de la clé dans les réponses et les outils, et la liaison
   des sessions à la clé (`ProviderCredential`).
5. Ne placer la clé ni dans l’empreinte de la configuration, ni dans une erreur,
   ni dans une sortie `Debug`.

Ensuite, `adapter` construira l’adaptateur avec une source qui appelle `key` pour
les seuls modèles approuvés. `Launches` et `ModelAccess` ne changent pas.

Un relais HTTP local qui ajouterait la clé n’a pas été retenu. Il ouvrirait un
port aux autres comptes de la machine et demanderait un client TLS au serveur.

## Limites

- Aucun parcours ne crée encore la connexion d’un fournisseur, et le service ne
  construit pas `PersonalModels`. Rien ne lit de déclarations sur la machine.
- Argentic ne suit pas les redirections, mais ne contrôle pas l’adresse IP obtenue
  par DNS. Il suit aussi les variables de proxy du processus. Le service
  devra démarrer sans ces variables et limiter ses connexions sortantes.
- Une version sans aucun modèle est également refusée : Argentic exige au moins un
  fournisseur dans sa configuration.
- Les [tests](../../src-tauri/crates/macro-server/tests/providers.rs) utilisent de
  vrais coffres, des clés fictives et aucun réseau. `Launches` y est ouvert avec
  `PersonalModels`, jusqu’à la recherche du déploiement. Le refus de l’adaptateur
  est vérifié directement, pas depuis une version publiée.
