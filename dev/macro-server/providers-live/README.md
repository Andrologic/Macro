# Deux fournisseurs personnels pendant sept jours

Depuis la racine du dépôt, sur Linux avec Rust, un compilateur C et les
dépendances Cargo verrouillées déjà en cache, lancer la recette locale avec

```sh
sh dev/macro-server/providers-live/run.sh --simulated
```

Le test ouvre deux serveurs HTTP sur la boucle locale et un espace temporaire.
Les modèles répondent par un appel d’outil déterministe. Aucun compte n’est
nécessaire. Le test vérifie une requête au premier modèle et huit au second.

## Essai facultatif avec deux services d’inférence

Réserver deux destinations distinctes compatibles avec Chat Completions en
flux et les appels d’outils. Utiliser uniquement des services locaux gratuits
ou des comptes de test sans facturation possible. Le script ne peut pas
contrôler le tarif. Une exécution peut demander plusieurs appels au modèle.
Le test confirme automatiquement les plans, y compris les adresses locales
déclarées. Vérifier les deux adresses avant de lancer la commande.

Créer hors du dépôt un fichier JSON privé (mode `0600`) sur le modèle suivant.
Remplacer les adresses et identifiants par ceux des services de test. Pour
un service local sans authentification, conserver une clé fictive non vide.
Le banc utilise une clé de coffre synthétique connue. Ne jamais y fournir de
clé personnelle ou de production.

```json
[
  {"destination":"http://127.0.0.1:11434/v1","model":"model-a","key":"synthetic-key-first"},
  {"destination":"http://127.0.0.1:1234/v1","model":"model-b","key":"synthetic-key-second"}
]
```

```sh
sh dev/macro-server/providers-live/run.sh --free-test-accounts /chemin/prive/fournisseurs.json
```

Le premier service fournit le modèle par défaut. Le second fournit le modèle
explicite. Le champ `model` contient l’identifiant envoyé au service, sans
le préfixe Macro. Seul le chemin du fichier passe dans l’environnement.
Le fichier reste sous la responsabilité de l’opérateur. Révoquer les clés
temporaires après la recette. Cargo fonctionne hors ligne dans les deux modes,
mais le mode configurable contacte les destinations indiquées.

## Résultat attendu et portée

Le [test Rust](../../../src-tauri/crates/macro-server/tests/deployment/providers.rs)
doit afficher `1 passed` pour le mode choisi. Une exécution sans test ne compte pas.

1. Un appareil fictif configure deux fournisseurs via `providers.configure`.
   La lecture par `providers.read` retrouve les deux connexions actives.
2. La première version du rapport ne nomme aucun modèle. La deuxième nomme
   explicitement celui du second fournisseur. Pour chaque version, le test
   vérifie la destination et le modèle du plan avant confirmation et lancement.
3. Le serveur programme la deuxième version, ferme le moteur et rouvre le
   stockage sans recevoir à nouveau les clés. L’inventaire contient deux rapports.
4. Le planificateur passe juste avant puis à chacune des sept échéances de
   9 h à Paris, du 10 au 16 janvier 2026. Seule l’horloge du test avance.
   L’appareil ne consulte plus l’inventaire. Une réponse Connect synthétique
   renouvelle le mandat et les droits avant chaque départ.
5. Après une nouvelle réouverture au moment de la dernière échéance, aucun
   départ ne se répète. L’appareil retrouve par `inventory.read` neuf exécutions
   distinctes réussies avec le résumé exact `3 orders` et la prochaine échéance
   le 17 janvier. Une autre formulation échoue même si le calcul est juste.

SQLite, le coffre, le moteur, le planificateur et l’adaptateur Argentic sont
réels. Le redémarrage se fait dans le même processus. La reconnexion correspond
à la reprise des lectures par l’appareil simulé. Cette recette ne valide ni une
session réseau Macro Connect, ni systemd, ni une semaine sans validation des
droits. Pour les essais du service installé, voir
[la recette en machine virtuelle](../system-test/service.sh).

## Parcours local depuis Desktop avec Macro Connect

Sur Linux, installer les dépendances du frontend avec Bun et disposer des
prérequis de compilation de Desktop, de Python 3, d’OpenSSL, de
`dbus-run-session` et de `gnome-keyring-daemon`. Depuis la racine, lancer

```sh
bash dev/macro-server/relay/desktop-native.sh --connect
```

Cette recette ne demande ni KVM ni installation système. Elle utilise des
répertoires temporaires, un bus D-Bus et un trousseau jetables. Elle démarre
Macro Connect depuis ses sources, le client TypeScript de Desktop et un
espace personnel Rust. Les échanges HTTPS restent sur la boucle locale.
Le banc perd la réponse de confirmation, redémarre le processus IPC, retrouve
l’association, puis configure deux fournisseurs. Pour chaque rapport, il
vérifie le refus sans approbation, confirme la destination prévue, lance le
rapport et rejoue la même demande. L’inventaire doit contenir deux exécutions
réussies. Chaque fournisseur reçoit deux requêtes, une pour lister les
fichiers et une pour rendre son rapport.

- Les commandes Tauri de stockage, de coffre et de chiffrement, SQLite,
  Secret Service, le transport Connect, la publication et le moteur sont réels.
- Le banc remplace la fenêtre par le `MockRuntime` de Tauri et transmet les
  invocations par des tubes. Bun assure le transport HTTP de Desktop.
  Les comptes, l’hôte, les archives et les réponses des modèles sont
  synthétiques. Le test démarre l’espace dans un binaire de test Rust.
- Pour les vues React avec un relais et un espace simulés, lancer la même
  commande sans `--connect`. Pour le paquet installé et systemd, utiliser
  `ONLY=connect` avec [service.sh](../system-test/service.sh) en machine virtuelle.

L’option `--connect` ne lit pas le fichier des fournisseurs facultatifs.
L’essai avec deux services d’inférence reste séparé.
