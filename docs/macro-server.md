# Macro Server — cahier des charges

**Décision produit du 22 décembre 2026.** Macro doit permettre à une personne de
déployer ses systèmes agentiques sur une machine qu’elle administre, puis de les
superviser depuis ses appareils. Le même service pourra ensuite être hébergé par
Macro. Cette cible remplace la proposition du 23 novembre et précise la
[section 3.10 du cahier des charges général](agentic-systems.md#310-serveur-macro).

Les fonctions serveur décrites ici restent à réaliser. Le
[parcours disponible dans le code intégré](functional-spec.md) repose sur
l’application locale. Les opérations AgSDL à distance devront être ajoutées au
contrat de Macro Connect.

[Déployer](#le-déploiement) · [Exécuter en autonomie](#travailler-sans-application-ouverte) ·
[Gérer les données et les coûts](#données-accès-et-consommation) ·
[Architecture](#architecture-commune) · [Hébergement](#préparer-lhébergement-par-macro) ·
[Recette](#ordre-de-réalisation-et-critères-de-recette)

## Première version proposée

> Je déploie « Contrôle du catalogue » depuis Architect. Dans Operate, je lance
> un premier contrôle. Une fois le rapport vérifié, je programme un passage
> quotidien à 8 h. J’éteins mon ordinateur. Le lendemain, je retrouve le
> rapport du jour ou l’explication de ce qui a empêché sa production.

Le propriétaire associe **un serveur personnel** à Macro Connect. Il peut y
déployer plusieurs systèmes, chacun avec une seule installation et une seule
version active. Les programmations locales restent inchangées.

Une fois le serveur configuré, le déploiement demande une confirmation et
les éventuelles entrées obligatoires manquantes. Le système se lance à la
demande. Pour un passage quotidien, le seul réglage est **l’heure**.

| Livraison | Périmètre |
| --- | --- |
| 1. Serveur personnel | Une configuration Linux avec Argentic, déploiement depuis Architect, lancement manuel ou quotidien, résultats et décisions dans Operate. |
| 2. Automatisation | Selon les usages, plusieurs installations d’une version, horaires avancés, événements, mémoire entre exécutions, échanges entre systèmes, conversations durables et accès mobile. |
| 3. Hébergement par Macro | Même service sur une instance gérée, avec maintenance, sauvegardes et migration dans les deux sens. |

## Le déploiement

| Objet | Identité et durée de vie |
| --- | --- |
| Système | Architect conserve le brouillon, les versions et leur provenance dans la bibliothèque d’origine. |
| Version | Une archive AgSDL et ses réglages Macro forment une copie immuable et numérotée. |
| Déploiement | Une machine conserve une installation nommée d’une version avec un propriétaire, une configuration et un historique propres. Son identité reste stable lors des mises à jour. |
| Exécution | Une demande admise crée un travail identifié avec sa version, sa configuration effective, ses entrées, ses fils de discussion, ses résultats et son dossier. |

**Lancer** crée une exécution ponctuelle. **Déployer** installe une version pour
des usages répétés. En local, le lancement et les programmations restent
utilisables sans compte Connect et sans déploiement préalable.

Le serveur attribue un identifiant stable au déploiement et conserve les
révisions de sa configuration. Chaque exécution sur le serveur indique
le déploiement, sa révision, le déclencheur et la version utilisée.

### Associer le serveur une fois

L’administrateur installe le service Linux et configure sur la cible un
fournisseur, un modèle par défaut et les accès nécessaires aux données.
Le propriétaire ouvre le lien d’association sur son ordinateur et confirme
l’identité du serveur. Dans les paramètres de Macro Connect, une fiche indique
son nom, son état, sa dernière communication et les éventuels blocages.

La première livraison vise une seule architecture Linux et un seul fournisseur
avec le harnais Argentic. Pour la recette, le serveur doit pouvoir lire les
données du jour à chaque passage, par exemple via un outil MCP HTTP autorisé.
La gestion de plusieurs serveurs et le paramétrage des fournisseurs depuis
Operate sont différés.

### Déployer depuis Architect

1. Sur une version enregistrée, choisir **Déployer**. Macro reprend le nom du
   système et le serveur associé. Il demande uniquement les entrées obligatoires
   manquantes. La version garde ses instructions et ses modèles déclarés.
   Le modèle par défaut s’applique si la version laisse le choix à l’hôte.
2. Le serveur vérifie la version et les accès. Il bloque le déploiement si
   un modèle est incompatible, si une connexion manque ou reste ambiguë,
   ou si le système dépend du portable. Macro indique comment résoudre le
   problème. Il ne change jamais de modèle ou de compte sans accord.
3. Vérifier la machine, la version, les entrées, les connexions et les
   permissions, puis confirmer. Le déploiement est disponible **à la demande**.
   Cette confirmation ne lance aucun travail et ne crée aucun horaire.

Le premier lancement manuel peut servir d’essai. Il exécute réellement le
système. Operate signale les éventuels appels payants et les actions externes
autorisées avant le lancement. Un environnement d’essai distinct est hors périmètre.

### Piloter depuis Operate

Les tâches, rapports et demandes humaines rejoignent la liste existante avec
le nom du serveur. Une ligne par déploiement indique la version active, le
dernier résultat et le prochain départ éventuel.

> **Contrôle du catalogue · v3**
> Serveur personnel · Dernier rapport disponible · Demain à 8 h (Europe/Paris)

Les lancements manuels et quotidiens réutilisent les entrées confirmées
dans Architect.

- **Lancer maintenant** crée une exécution sans déplacer l’échéance suivante.
- **Programmer** permet de saisir une heure. Operate affiche le fuseau du
  poste et le prochain départ. Enregistrer l’heure autorise les passages
  quotidiens avec les permissions déjà approuvées. Effacer l’horaire ramène
  le système au lancement à la demande.
- **Suspendre le déploiement** bloque les nouveaux départs, même manuels.
  **Réactiver** vérifie les accès et reprend au prochain horaire prévu.
  Les travaux déjà admis suivent leur cours.
- **Retirer** désactive les départs et révoque l’autorisation. Avant confirmation,
  afficher les travaux encore actifs. La suppression de l’historique reste distincte.

Une question ou une approbation ouvre le fil concerné dans « À traiter ».
L’utilisateur peut répondre ou arrêter une exécution. Une machine injoignable
garde son dernier état daté. Operate attend sa confirmation avant d’annoncer
le succès d’une commande.

### Mettre à jour un déploiement

Si le système est déjà déployé, Architect propose **Mettre à jour** et présente
les changements de version, d’entrées et de droits. Une nouvelle sauvegarde
dans Architect ne change rien au serveur tant que le propriétaire n’a pas confirmé.

La cible vérifie la nouvelle version avant de remplacer la révision active en
une seule opération. Un échec laisse la précédente en service. Les exécutions
déjà admises conservent leur version. La mise à jour conserve l’horaire et
respecte une éventuelle suspension. Revenir à une version compatible utilise
le même parcours et n’annule aucun effet déjà produit chez un tiers.

## Travailler sans application ouverte

### Une règle pour les lancements quotidiens

Le serveur conserve dans SQLite l’heure, le fuseau IANA du poste au moment
de la programmation, les entrées et l’identité du déploiement. Un voyage de
l’utilisateur ou un serveur réglé en UTC ne déplace pas l’heure convenue.
Lors du changement d’heure, si l’heure prévue n’existe pas, le travail démarre
au premier instant valide qui suit. Si elle se présente deux fois, seule la
première occurrence compte.

Chaque échéance est identifiée par la programmation et son instant UTC.
Le serveur conserve la version et la configuration en vigueur au départ.
Il distingue trois situations.

- **Le poste de l’utilisateur est éteint.** Le serveur lance le travail normalement.
- **Le serveur était arrêté à l’heure prévue.** L’échéance est signalée comme
  manquée. Il n’y a aucun lancement tardif automatique. « Lancer maintenant »
  reste disponible si l’utilisateur souhaite rattraper le travail.
- **Une exécution du déploiement est encore active**, y compris en attente
  d’une décision. Le serveur ignore l’échéance et en indique la raison.
  Un lancement manuel renvoie vers l’exécution active.

Une demande déjà admise dont la réponse s’est perdue conserve son identité.
Chaque échéance laisse un résultat consultable ou un motif d’échec, de blocage
ou d’interruption. Si la source attendue est indisponible, le rapport le signale
et précise la date des données effectivement utilisées.

### Une règle pour les coupures de Connect

En activant le déploiement, le propriétaire autorise le serveur à effectuer
les départs convenus avec les permissions acceptées. Cette autorisation durable,
appelée **mandat**, reste valide lorsque les applications sont fermées.
Dissocier un appareil bloque ses commandes. Révoquer le mandat suspend les
nouveaux départs du déploiement.

Pendant une panne du relais, les lancements autorisés continuent tant que
le mandat est valide. À expiration, les nouveaux départs sont suspendus.
La même règle s’applique à tous les déploiements, sans mode hors ligne à choisir.
Le propriétaire peut suspendre ou arrêter le service localement. Toute nouvelle
commande distante requiert une autorisation valide. Une révocation à distance
reste indiquée comme en attente jusqu’à confirmation de la cible. À la reconnexion,
le serveur vérifie les révocations avant de renouveler le mandat.

### Questions et approbations

Le serveur enregistre chaque demande avec son identifiant, sa révision et son
échéance éventuelle. Il conserve les réponses et le motif d’une expiration.
Une attente peut bloquer une partie du travail, selon le système. Les délais
d’approbation continuent de courir pendant une pause ou une déconnexion.

Deux appareils autorisés peuvent ouvrir la même demande. La première réponse
valide est retenue. L’autre appareil reçoit l’état à jour. Réessayer la même
réponse après une coupure retrouve son reçu. La demande résolue disparaît des
listes « À traiter » sur tous les appareils.

À l’étape 1, chaque application desktop connectée affiche une notification
par événement avec un lien vers le fil concerné. Sans client connecté, le
journal et la synchronisation au retour assurent la continuité. Les notifications hors
application et les décisions depuis Macro Pilot relèvent de l’étape 2.

## Données, accès et consommation

### Trois espaces de stockage

| Espace | Contenu et règle |
| --- | --- |
| Version | Archive, réglages et provenance vérifiés. Les ressources sont en lecture seule. La cible protège la copie tant qu’un usage local la référence. |
| Déploiement | Configuration, déclenchements, références aux connexions, mandat, limites et historique des changements. À l’étape 2, mémoire et données métier explicitement conservées entre exécutions. |
| Exécution | Entrées effectives, dossier privé, fils, journal, résultats et mesures de consommation. La politique de conservation s’applique après la fin des travaux. |

À l’étape 2, un système de veille pourra conserver les identifiants des articles
déjà traités. Le propriétaire pourra consulter, limiter et effacer cette mémoire.
Les droits de lecture et d’écriture sont explicites. Un autre déploiement,
même issu de la même version, doit obtenir une autorisation de partage.
L’historique des fils ne devient pas automatiquement la mémoire des agents.

La machine crée un dossier privé par exécution, distinct de la copie de la
version. Aucun dossier personnel du poste d’origine n’est monté. Les permissions
du système peuvent réduire les accès accordés par la machine. Le confinement
des sous-processus protège la base, le coffre, les clés Connect, les autres
exécutions et le reste de l’hôte. Seuls les profils vérifiés peuvent démarrer.

Les rapports se lisent dans Operate. L’exploration du dossier distant et le
transfert de fichiers de travail sont différés. La purge préserve les travaux actifs,
les versions référencées et les reçus utiles à la reprise. La suppression d’une
exécution terminée libère son dossier.

### Connexions et permissions

Le serveur dispose d’un coffre utilisable après démarrage sans ouverture de
session graphique. Séparer l’identité Connect, les accès fournisseurs et les
secrets MCP. À l’étape 1, l’administrateur fournit les identifiants dédiés sur
la cible par saisie masquée ou par le gestionnaire de service. Le desktop
affiche les connexions nécessaires et leur état sans révéler leurs valeurs.

Les droits d’utilisation des connexions sont propres au déploiement. Ils
tiennent compte de son origine approuvée, de la destination MCP et du nom du
secret. Un identifiant de système importé ne suffit jamais à obtenir un accès.
La rotation conserve les références valides. Seul l’adaptateur ou le processus
autorisé reçoit la valeur nécessaire. SQLite conserve les références et leurs
générations. Exclure les valeurs des archives, journaux, événements, arguments
de commande, diagnostics et reçus.

### Limites et coûts

Le serveur vérifie avant le départ et pendant le travail les limites communes
de durée, d’appels aux modèles, de travaux simultanés, de ressources et de
stockage. Si un plafond est atteint, il refuse le départ ou arrête le travail
concerné. Une même durée de conservation s’applique aux exécutions terminées.
Ces valeurs sont documentées et vérifiées pendant la recette. Aucun formulaire
de quotas ni de budgets par déploiement n’est prévu en première version.

Operate indique la cause d’un arrêt ou d’un départ refusé et les mesures de
consommation disponibles. Un relevé manquant reste signalé comme tel.
Les budgets en monnaie, les seuils d’alerte et les tableaux de coûts sont différés.

## Architecture commune

| Composant | Responsabilité |
| --- | --- |
| Macro Desktop | Architect garde la bibliothèque, prépare les versions et recueille l’accord de déploiement. Operate pilote les exécutions locales et distantes, affiche les résultats et recueille les réponses aux agents. |
| Macro Connect | Associer les appareils, établir l’identité et les droits, annoncer les capacités et relayer les commandes, les reçus et les événements. |
| Macro Server | Posséder les versions reçues, les déploiements, SQLite, le coffre, le planificateur, les dossiers et les journaux de la machine. Appliquer la politique locale. |
| Argentic | Vérifier les sources AgSDL, exécuter les systèmes, gérer les agents, les appels d’outils, les décisions et les mécanismes de reprise admissibles. |

Le service Rust `macro-server` embarque le moteur Argentic et partage avec le
desktop les services Rust de lancement, de programmation et de réponse aux
agents. Les adaptateurs Tauri et Connect fournissent le contexte d’autorisation
et distribuent les événements. Le service fonctionne sans Tauri, WebView,
interface graphique ni bibliothèque Architect ouverte.

### Installer et exploiter le service

Fournir un paquet vérifiable, une unité `systemd` et une interface locale en
ligne de commande. Le processus démarre sous un compte dédié sans privilèges
avec une racine privée et un verrou par répertoire de données. Borner les
redémarrages et arrêter proprement les sous-processus. Le diagnostic local
contrôle SQLite, le coffre, l’association, les modèles et le confinement sous
ce compte, y compris au redémarrage avant toute connexion graphique.

La machine ouvre une connexion sortante vers le relais Connect. L’administration
locale utilise au besoin un socket Unix protégé. Les routes HTTP de l’ancien
[prototype sans interface](../HEADLESS.md) restent hors du service.
L’auto-hébergement confie l’exécution et les données au propriétaire de la
machine. Le pilotage distant prévu dépend du compte et du
[relais Connect](macro-pilot/open-decisions.md#frontière-publique-et-privée).

### Associer et autoriser

Pendant l’association, le service garde le secret de réclamation. Il enregistre
sa session d’appareil et sa clé d’instance. La confirmation lie l’identité de l’instance à
sa clé publique. Utiliser TLS vers le relais. Limiter les données conservées par
le relais aux besoins de routage et de reçu. L’historique de travail reste sur
la machine d’exécution.

Négocier les capacités dans le [contrat Connect](macro-pilot/content-contract-v2.md).
Une capacité annoncée permet d’afficher une action. À chaque lecture ou effet,
la cible vérifie l’acteur, l’instance, la génération des droits et, pour une
modification, la révision attendue de la ressource.

Un seul propriétaire pilote ses systèmes depuis ses appareils associés.
Il n’attribue aucun rôle. Le serveur vérifie toujours le droit correspondant
à chaque opération sur la ressource visée. Une lecture ne permet pas de lancer,
une réponse ne vaut pas approbation et l’activation exige un accord sur le plan
effectif. Seul l’administrateur local peut fournir ou modifier les secrets.

Permettre au propriétaire de consulter, renouveler et révoquer les accès. Dès
qu’une révocation est connue, interrompre les transferts concernés, invalider
les actions de la session et retirer les données protégées de ses vues.
Réautoriser également la consultation des reçus.

### Publier une version et admettre un départ

1. **Transférer la version.** Le desktop transmet l’origine approuvée, la fiche
   de version, l’archive `.agsdl` standard et le fichier `macro-settings.json`.
   La configuration du déploiement et les entrées d’une demande voyagent séparément.
   Le contrat de transfert des versions doit permettre de publier une copie
   sans céder la bibliothèque source.
2. **Vérifier et conserver.** La cible reçoit les octets dans un espace temporaire
   privé et borné. Elle contrôle tailles et empreintes SHA-256, ouvre l’archive
   avec `open_archive_bytes`, vérifie l’inventaire avec Argentic et valide les
   réglages. L’empreinte des octets et le `source_sha256()` de compilation restent
   distincts. Seule la paire complète et vérifiée peut être publiée. Nettoyer
   les réceptions abandonnées après expiration et contrôle des références.
3. **Calculer le plan.** Résoudre les modèles, programmes, outils, destinations,
   permissions et références au coffre sur la cible à partir des agents accessibles
   et des appels directs, y compris dans les compositions. Appliquer la même
   validation aux demandes manuelles et aux échéances pour les
   [entrées déclarées](agentic-systems.md#311-champs-précis-au-lancement).
4. **Recueillir l’accord.** Lier la décision à la machine, au déploiement, à
   l’origine, à la préparation et à l’empreinte du plan présenté. Redemander
   l’accord si les permissions s’étendent, si un script ou une destination MCP
   change de manière significative ou si la politique de la cible l’invalide.
5. **Admettre le travail.** Revérifier les droits ou le mandat, les prérequis, les
   limites et l’accord au moment du départ. Créer le dossier, retenir la copie
   privée avec `retain` et la lier au contexte de confiance avec `bind_scope`.
   Enregistrer ensemble dans SQLite l’identité d’exécution, la version, la
   révision de configuration sans secrets, l’éventuelle échéance et le reçu.
   Le moteur prend en charge cette exécution identifiée.

Pour éviter qu’une machine disparue bloque la bibliothèque, le transfert
s’appuie sur une copie locale temporaire vérifiée. La version d’origine est
réservée le temps de préparer cette copie. Les usages locaux continuent de
la protéger. Les copies temporaires inutilisées expirent automatiquement.
La cible protège sa propre copie dès la publication. Une perte de reçu demande
de vérifier l’état de l’opération avant toute relance. Ni l’expiration ni une
suppression dans Architect ne retirent un déploiement distant.

### Reconnexion, panne et restauration

- **Commande répétée.** Affecter à chaque opération un identifiant stable lié à
  l’acteur et à la cible, avec une empreinte des paramètres hors secrets. Après
  reconnexion, une tentative identique retrouve son reçu ou son état en cours.
  Le même identifiant avec d’autres paramètres est refusé.
- **Vue distante.** Identifier chaque ressource par l’origine du relais, le compte,
  l’instance et son identifiant sur cette instance. Lire les résumés puis les
  détails à la demande avec des tailles bornées. Reprendre le flux d’événements
  par curseur. Une rupture déclenche une resynchronisation des éléments concernés.
- **Redémarrage.** Rapprocher réservations, reçus et état du moteur avant tout
  nouveau départ. Reprendre les programmations. Pour les travaux en cours,
  appliquer les seules reprises prises en charge par Argentic et l’hôte.
  Signaler les interruptions dans Operate. Un effet externe incertain reste
  à vérifier avant toute répétition.
- **Maintenance.** Journaliser acteur, cible, opération, décision, heure et
  identifiants. Borner et renouveler les journaux. Vérifier la signature du
  paquet, suspendre les nouveaux départs, laisser finir ou arrêter explicitement
  les travaux, sauvegarder SQLite et les artefacts associés, puis appliquer les
  migrations. Prévoir un retour à une sauvegarde compatible.
- **Restauration.** Restaurer les versions, configurations, dossiers et historiques
  de manière cohérente. Traiter le coffre et l’identité Connect séparément.
  Sur une machine de remplacement, réassocier l’instance, réautoriser les accès
  et vérifier que l’ancien serveur ne déclenchera plus le même travail avant
  de réactiver les programmations.

## Préparer l’hébergement par Macro

Dès l’étape 1, garder le même binaire, le même protocole, les mêmes objets de
déploiement et les mêmes parcours Architect et Operate pour les deux offres.
Isoler l’administration de l’infrastructure du travail des agents. Les archives
et les configurations réutilisables doivent pouvoir changer de machine sans
embarquer les chemins locaux ou les identifiants de la machine d’origine.

À l’étape 3, Macro prend en charge la création d’une instance isolée par client,
son stockage persistant, son coffre, sa maintenance, ses sauvegardes, ses quotas
et sa facturation. Définir et tracer les accès des opérateurs et leur révocation.
L’utilisateur garde la maîtrise des déploiements, des permissions et des données.

Une migration dans les deux sens doit suspendre les départs à la source, régler
le sort des travaux actifs, transférer les versions et les données choisies,
puis vérifier la compatibilité et réautoriser les connexions à destination.
L’utilisateur confirme le changement de machine. Une seule cible peut ensuite
traiter les déclenchements. En cas d’échec, indiquer où reprendre et conserver
une possibilité de retour sans double lancement.

## Ordre de réalisation et critères de recette

| Lot de la première livraison | Preuve attendue |
| --- | --- |
| 1. Serveur personnel | Associer le service Linux. Redémarrer sans session graphique, retrouver les accès et produire un rapport avec Argentic depuis une version installée pour la recette. |
| 2. Déploiement et lancement manuel | Depuis une version sans entrée obligatoire, déployer en vérifiant le plan sans remplir de formulaire. Retrouver la version dans Operate, la lancer, répondre à une demande et arrêter le travail. Vérifier qu’un transfert interrompu ou un reçu perdu ne crée ni doublon ni blocage de la bibliothèque. |
| 3. Rapport quotidien | Saisir uniquement 8 h sur un poste réglé sur Europe/Paris, puis l’éteindre. Modifier les données à la source. Vérifier que le serveur en UTC produit un seul rapport à l’heure prévue avec les nouvelles données. Simuler ensuite une panne de la source et vérifier le motif affiché. Tester le changement d’heure, l’échéance manquée, le travail déjà actif et la reconnexion au relais. |
| 4. Exploitation | Mettre à jour un système sans en créer un second, préserver les travaux en cours et la suspension. Vérifier le retrait, la révocation, l’isolement, les plafonds, la purge, le paquet signé et la restauration sans double départ. |

### Évolutions hors de la première livraison

- **Plusieurs installations et horaires.** Une même version pourra analyser
  deux boutiques avec des connexions et des horaires indépendants. Les options
  de calendrier, les essais séparés, le suivi détaillé des coûts et la gestion
  de plusieurs machines attendront un usage qui les justifie.
- **Événements et conversations.** À l’étape 2, vérifier qu’un événement
  d’un connecteur, d’un webhook ou d’un autre système, même livré deux fois,
  crée un seul travail autorisé. Une conversation durable retrouve le contexte
  permis sans solliciter de modèle pendant l’inactivité.
- **Fichiers et secrets.** Avant tout téléchargement, vérifier les droits, la
  taille, l’intégrité et le confinement du fichier dans le dossier d’exécution.
  Un futur dépôt de secret depuis le desktop exigera un canal chiffré de bout
  en bout vers la machine confirmée, un droit distinct et un reçu par opération.
- **Hébergement.** À l’étape 3, rejouer la recette sur une instance gérée
  et vérifier la migration aller-retour.

### Points d’appui dans le dépôt

| Existant | Évolution nécessaire |
| --- | --- |
| [Moteur embarqué](../src-tauri/src/agsdl_host.rs), [lancement](../src-tauri/src/architect_launch/start.rs) et [adaptateur Tauri](../src-tauri/src/commands/agsdl_execution.rs) | Extraire les services communs et fournir sur la cible un catalogue de versions vérifiées, indépendant de la bibliothèque de l’auteur. |
| [Planificateur local](../src-tauri/src/architect_launch/schedule.rs) et [reprise](../src-tauri/src/architect_launch/recovery.rs) | Détacher le démarrage de Tauri, mémoriser le fuseau du poste à la programmation et rapprocher les reçus. La reprise des agents actifs reste limitée. |
| [Catalogue Pilot](../src/services/macroPilot/desktopTaskCatalog.ts), [client Connect](../src/services/macroPilot/consumerTransport.ts) et [Operate](../src/services/operateInboxModel.ts) | Les tâches AgSDL sont exclues du catalogue actuel. Définir les lectures et commandes distantes, les négocier avec le relais et fournir un producteur Rust indépendant de l’interface. |
| [Transfert de conversations](../contracts/macro-pilot/v2/transfer-transit/contract.md) et [réception native](../src-tauri/src/db/connect_transfer/staging.rs) | Réutiliser les mécanismes de segmentation et de reprise adaptés aux archives avec un contrat de publication propre. |
| [Sauvegarde du profil](local-profile-backup.md) | La restauration desktop détache les accès et l’association. Qualifier la restauration autonome du serveur et des mandats. |

### Vérifications techniques avant la première livraison

Ces choix relèvent de la qualification du serveur. L’utilisateur n’a pas à
les refaire à chaque déploiement.

- Qualifier une architecture Linux, un fournisseur et un coffre sous le compte
  de service, y compris au redémarrage.
- Fixer les garanties de confidentialité des archives, des résultats et des
  fils sur Connect, puis vérifier les droits de chaque opération.
- Fixer une durée commune de validité hors connexion. Vérifier que le propriétaire
  voit quand une révocation est encore en attente.
- Tester l’expiration des copies temporaires après la disparition d’une machine
  et la récupération d’un reçu après reconnexion.
- Calibrer les plafonds et la conservation sur les premiers usages, y compris
  lorsque le fournisseur ne renvoie aucun relevé.
