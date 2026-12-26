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
rapport et rejoue la même demande. Le [lecteur d’Operate](../system-test/connect-native.ts)
doit voir le déploiement sans exécution avant le lancement. Il relit le modèle
et l’accès au réseau local, puis retrouve une seule exécution liée pour chaque
demande rejouée. Il vérifie la version, l’heure de début et le rapport complet.
Avec les modèles simulés, chaque fournisseur reçoit deux requêtes, une pour lister les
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

### Rejouer avec deux modèles locaux

Démarrer deux services de test sans authentification sur deux ports distincts
de `127.0.0.1`. Ils doivent accepter Chat Completions en flux et les appels
d’outils sur `/v1/chat/completions`. Par exemple, avec deux fichiers GGUF
locaux compatibles et llama.cpp, lancer dans deux terminaux distincts

```sh
llama-server --host 127.0.0.1 --port 37651 -m "$MODEL_A" -a lfm-q4 --jinja -ngl 0 -t 3 -c 8192 -np 1 --temp 0 --no-webui
llama-server --host 127.0.0.1 --port 37652 -m "$MODEL_B" -a lfm-q8 --jinja -ngl 0 -t 3 -c 8192 -np 1 --temp 0 --no-webui
```

Vérifier que les deux processus ont bien ouvert leurs ports avant de lancer

```sh
bash dev/macro-server/relay/desktop-native.sh --connect 37651 lfm-q4 37652 lfm-q8
```

Les arguments sont deux couples port et identifiant de modèle. Ce mode utilise
des clés fictives et ne lit aucun fichier de comptes. Le banc vérifie pour
chaque plan le fournisseur, le modèle et la destination, puis exige le résumé
exact `3 orders` et deux exécutions distinctes au total. Le nombre d’appels
d’outils dépend du modèle. Vérifier les traces de génération des deux
processus pour attester l’inférence, puis les arrêter après le test.
Deux quantifications du même modèle permettent de vérifier le routage
vers deux services distincts. Elles ne démontrent pas la compatibilité avec
deux familles de modèles.

Pour la recette de sept jours, réutiliser ces ports et identifiants dans
le fichier privé décrit plus haut et lancer `--free-test-accounts`.

### Vérifier les invocations dans une fenêtre WebKitGTK

Sur Linux avec Xvfb, xauth et WebKitGTK, ajouter `--xvfb` en premier argument.
Pour utiliser les services locaux de l’exemple précédent, lancer

```sh
bash dev/macro-server/relay/desktop-native.sh --xvfb --connect 37651 lfm-q4 37652 lfm-q8
```

Sans les couples port et modèle, les fournisseurs restent simulés.
Le script ouvre un affichage virtuel privé. Le processus Rust crée une
fenêtre Tauri avec Wry. Une page de test intégrée lit les demandes de Bun
par une commande dédiée, appelle les commandes Desktop par le pont JavaScript
de Tauri et renvoie leurs résultats. Le redémarrage IPC recrée la fenêtre.
Le client TypeScript et le transport HTTPS restent dans Bun. Cette recette
ne vérifie ni le rendu de l’application React ni les interactions de bureau.
