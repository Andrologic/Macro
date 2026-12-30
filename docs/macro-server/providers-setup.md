# Configurer les fournisseurs personnels

Cette page décrit la configuration, côté serveur, des fournisseurs d’un espace
personnel : déclarations, clés et modèle par défaut. Le code est dans
[`connections::access::setup`](../../src-tauri/crates/macro-server/src/connections/access/setup.rs).
Il coordonne les [réglages et l’accès aux modèles](providers.md) avec le
[coffre](spaces.md#coffre), sans second stockage.

Le [producteur Connect](../../src-tauri/crates/macro-server/src/connect/providers.rs)
expose `providers.read`, `providers.configure`, `providers.renew` et `providers.revoke`
dans des enveloppes scellées. La capacité `macro-server-providers-1` et le droit
`providers.manage` sont nécessaires. Desktop relit les générations à chaque
modification. Seul l’appareil qui configure le fournisseur saisit la clé.
La lecture de l’état ne permet pas de la récupérer.

Un fournisseur peut aussi être une [adresse du réseau local](../../contracts/macro-pilot/v2/macro-server/contract.md#fournisseur-du-réseau-local).
Le serveur la classe lui-même. La déclarer n’autorise aucun appel : tant qu’aucun
plan ne porte l’accord pour cette adresse, ses modèles restent bloqués.
Le filtre systemd qui interdit les réseaux privés et la boucle locale
s’applique aux espaces invités. Il reste inchangé.

Après configuration, la publication suivante utilise le catalogue à jour.
La commande d’installation ne coupe aucun travail pour changer de modèle.

## Dans Desktop

Après l’[association](desktop-session.md#raccord-des-trois-surfaces), ouvrir
**Paramètres → Macro Connect → Modèle du serveur**.

1. Ajouter un fournisseur. OpenAI Responses et Anthropic Messages proposent
   un nom court et une adresse. Pour Chat Completions, indiquer l’adresse du
   service compatible. Vérifier la destination avant de saisir la clé.
2. Saisir un identifiant de modèle par ligne. Choisir le premier comme modèle
   par défaut si nécessaire. Une adresse de boucle locale désigne la machine
   qui exécute Macro Server.
3. Enregistrer et vérifier le modèle par défaut. **Configuré** indique que le
   serveur connaît le fournisseur. L’enregistrement ne teste pas le modèle.
   Une exécution depuis Operate peut entraîner des frais chez le fournisseur.

Les [outils MCP](desktop-mcp.md) sont facultatifs. Ne les configurer que
si le système à déployer en a besoin.

## Interface

`PersonalSetup::open(store, instance, clock)` relit la politique de l’hôte, puis
restaure les réglages enregistrés. L’appelant partage une seule valeur par espace.
`models()` fournit les modèles à donner à `Launches`. Ils suivent les changements
sans redémarrage.

| Méthode | Effet |
| --- | --- |
| `state(author)` | Réglages et connexions de modèles, avec leurs générations. Aucune clé. |
| `configure(author, …)` | Enregistre les clés fournies, puis remplace ensemble les déclarations et le modèle par défaut. |
| `renew(author, …)` | Remplace la clé d’une connexion active. |
| `revoke(author, …)` | Rend une clé inutilisable. Le modèle par défaut ne change pas. |

Dans `configure`, un fournisseur sans clé garde sa connexion, même révoquée. La
connexion du modèle par défaut doit être active. Après une révocation, seule une
nouvelle clé donnée à `configure` rétablit la connexion.

Un fournisseur retiré de la liste n’est plus proposé, mais sa clé reste dans le
coffre. `state` montre encore sa connexion et `revoke` l’accepte.

## Droits

Chaque changement relit l’état actuel dans la transaction SQLite qui l’enregistre :
la réservation de chaque clé pour `configure` et `renew`, la révocation pour
`revoke`, puis les réglages pour `configure`. `configure` et `renew` font aussi un
premier contrôle avant de prendre le coffre.

| Condition | `state`, `revoke` | `configure`, `renew` | Code du refus |
| --- | --- | --- | --- |
| Espace du propriétaire | Exigé | Exigé | `provider_forbidden` |
| Même compte dans la politique et dans l’espace | Exigé | Exigé | `SPACE_IDENTITY_MISMATCH` |
| Appareil associé avec le droit `providers.manage` | Exigé | Exigé | `forbidden` |
| Admission ouverte, sans retenue | Non | Exigé | `SPACE_ADMISSION_CLOSED` |
| Droits validés depuis moins de 24 heures | Non | Exigé | `rights_expired` |

La révocation reste donc possible pendant une suspension. L’appelant doit
authentifier la session de l’appareil et fournir des déclarations qualifiées par
l’hôte, jamais le contenu brut d’une demande.

## Concurrence et reçus

- `configure` attend la génération des réglages et celle de chaque connexion dont
  il remplace la clé. `renew` attend celle de la connexion. Une valeur dépassée
  donne `GENERATION_CONFLICT`. `configure` compare tout avant d’écrire la première clé.
- Le coffre est toujours pris avant SQLite. La relecture des droits a lieu sous ces
  deux verrous et n’emploie que la transaction en cours.
- Un retrait des droits de l’appareil enregistré avant cette transaction refuse le
  changement, sans réservation ni reçu. Un retrait enregistré après la réservation
  d’une clé n’annule pas cette écriture.
- `revoke` n’attend aucune génération : une révocation l’emporte toujours.
- Répéter une opération rend son premier reçu. Le même identifiant avec d’autres
  paramètres donne `OPERATION_CONFLICT`.
- Les reçus et les empreintes ne contiennent ni clé ni empreinte de clé. Une
  répétition avec une autre clé rend donc le premier reçu, sans changer la clé.

## Interruption

Les réglages changent en dernier, dans la transaction qui vérifie les connexions
et enregistre le reçu. Un appelant qui n’attend plus la réponse n’arrête pas
l’opération.

| Arrêt | Après le redémarrage |
| --- | --- |
| Avant l’écriture d’une clé dans le coffre | Cette opération reste refusée avec `VAULT_UNAVAILABLE`. Relire `state` et employer un nouvel identifiant. |
| Après une ou plusieurs clés | Les anciens réglages restent en vigueur. Répéter la même demande avec les mêmes clés la termine, sans réécrire les clés déjà enregistrées. |
| Après la transaction finale | La configuration est restaurée. Une répétition rend le reçu. |

Si une clé remplace celle d’un fournisseur déjà déclaré, elle sert dès son
enregistrement, même si la suite de `configure` échoue.

## Limites

- Un droit retiré pendant `configure` arrête les clés suivantes et les réglages,
  mais laisse les clés déjà réservées. Un appareil autorisé les voit avec `state` et
  peut les révoquer.
- La politique de l’hôte est un fichier, hors de SQLite. Elle est relue dans chaque
  transaction, mais l’hôte peut la remplacer entre cette lecture et la validation.
- Les [tests du module](../../src-tauri/crates/macro-server/src/connections/access/setup/tests.rs)
  et l’[essai avec deux processus](../../src-tauri/crates/macro-server/tests/providers/restart.rs)
  utilisent des clés fictives. Ils n’appellent aucun fournisseur et ne valident pas
  le service installé. La [recette sous systemd](connect.md#recette-du-service-sous-systemd)
  vérifie séparément le diagnostic du paquet et la relecture des deux fournisseurs
  après redémarrage de la VM, avec une clé scellée et un programme de test.
