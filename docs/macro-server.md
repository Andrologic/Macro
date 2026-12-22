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

## Ce que l’utilisateur doit pouvoir faire

> Je conçois un système dans Architect, je teste une version sur mon serveur,
> je l’active et j’éteins mon ordinateur. Le système travaille aux heures convenues.
> Quand je reviens dans Operate, je retrouve ses résultats, ses questions et ses incidents.
> Je peux modifier le brouillon sans perturber le service.

Par exemple, une même version d’un système de contrôle vérifie les catalogues
de deux boutiques. Le déploiement « Boutique Nord » lit chaque matin
à 8 h les données du jour via une connexion autorisée. « Boutique Sud » utilise
une autre connexion le lundi à 9 h. Leurs rapports, limites et décisions restent
séparés sur le serveur commun. L’utilisateur peut passer « Boutique Nord »
en version 4 et laisser « Boutique Sud » en version 3.

### Trois étapes de livraison

| Étape | Résultat attendu | Périmètre |
| --- | --- | --- |
| 1. Déployer sur son serveur | Un système fournit un résultat utilisable, ordinateur personnel éteint. | Linux, Argentic, un propriétaire et ses appareils, association Connect, déploiement depuis Architect, essais, lancements à la demande et programmés, suivi dans Operate, mises à jour manuelles, limites et restauration. |
| 2. Automatiser dans la durée | Un système traite de nouvelles demandes ou données en retrouvant le contexte autorisé. | Événements, connecteurs métier, mémoire entre exécutions, échanges entre systèmes, conversations durables, notifications et décisions mobiles. |
| 3. Choisir son hébergement | L’utilisateur peut créer une machine administrée par Macro ou revenir à son propre serveur. | Création d’instances isolées, maintenance, capacité, sauvegardes, facturation et migration dans les deux sens. |

Pour la première livraison, qualifier le harnais Argentic sur une architecture
Linux avec un fournisseur accessible sous le compte de service. La recette
inclut une source de données accessible depuis le serveur, par exemple un
outil MCP HTTP autorisé.
Les autres systèmes d’exploitation, harnais, comptes personnels, outils locaux
et transferts de fichiers avancés seront proposés selon les capacités vérifiées.

## Le déploiement

| Objet | Identité et durée de vie |
| --- | --- |
| Système | Architect conserve le brouillon, les versions et leur provenance dans la bibliothèque d’origine. |
| Version | Une archive AgSDL et ses réglages Macro forment une copie immuable et numérotée. |
| Déploiement | Une machine conserve une installation nommée d’une version avec un propriétaire, une configuration et un historique propres. Son identité reste stable lors des mises à jour. |
| Exécution | Une demande admise crée un travail identifié avec sa version, sa configuration effective, ses entrées, ses fils de discussion, ses résultats et son dossier. |

**Lancer** crée une exécution ponctuelle. **Déployer** installe une version pour
des usages répétés. Le lancement et les programmations locales restent utilisables
sans compte Connect et sans déploiement préalable.

Un système peut avoir plusieurs déploiements sur une même machine ou sur des
machines différentes. Le serveur attribue un identifiant à chaque déploiement
et conserve les révisions de sa configuration. Le nom sert à l’affichage.
Chaque exécution issue d’un déploiement indique son identifiant, la révision
de sa configuration, son déclencheur et l’identité de la version utilisée.

### Ajouter une machine

Dans **Paramètres → Machines**, Macro Connect présente cet ordinateur, les autres
ordinateurs associés et les serveurs. Chaque ligne affiche le nom, le type,
l’état de connexion, la dernière communication, les capacités et le nombre de
déploiements. Les informations anciennes sont datées. « Ajouter une machine »
permet de connecter un ordinateur ou d’installer un serveur personnel.
« Créer un serveur hébergé par Macro » arrivera à l’étape 3.

1. L’administrateur installe le service sur la machine cible. La procédure vise
   une seule commande d’installation et un démarrage automatique.
2. Le service fournit un lien d’association. Depuis un appareil de confiance,
   le propriétaire confirme l’identité de la machine et choisit son nom.
3. L’administrateur configure les accès fournisseurs et les connexions nécessaires
   sur le serveur. Macro indique les modèles, outils, ressources et accès utilisables
   sous le compte de service. Macro explique comment résoudre chaque blocage.
4. Le propriétaire gère les déploiements et les accès courants depuis Macro Desktop.
   La commande d’administration locale reste disponible en cas de panne de Connect.

### Préparer, tester et activer dans Architect

**Enregistrer une version**, **Lancer** et **Déployer** sont trois actions
distinctes. Depuis un brouillon modifié, Architect propose d’enregistrer une
version avant de la déployer. Une version déjà enregistrée peut être choisie
directement. Le choix « Où » présente les machines et précise les fonctions
que chacune prend en charge.

1. **Configurer le déploiement** en choisissant le nom, la machine, la version,
   les entrées, les modèles, les connexions, le déclenchement, les limites et
   la durée de conservation. Les rapports arrivent dans Operate par défaut.
2. **Vérifier les prérequis sur la cible** avant de confirmer le plan qu’elle
   renvoie. La machine signale les programmes, modèles ou accès manquants.
   Un système qui exige un dossier choisi sur le portable, un onglet ouvert
   sur celui-ci ou une saisie privée à chaque départ ne peut pas démarrer seul.
   L’interface explique comment rendre la source accessible au serveur.
3. **Tester sur le serveur** si l’utilisateur souhaite essayer la version avant
   de l’activer. L’interface indique les coûts et effets externes possibles
   avant de demander son accord. L’essai apparaît dans Operate avec ses propres
   entrées et son propre dossier. Il laisse les déclenchements et la version
   en service inchangés.
4. **Activer le déploiement** après avoir vérifié la version, la machine, les
   permissions, les limites et la prochaine échéance éventuelle. La confirmation
   enregistre sur le serveur la configuration et l’autorisation des futurs
   départs. L’activation seule ne lance aucun travail.

### Administrer dans Operate

Macro conserve ses trois modes Architect, Operate et Chat. Operate réunit deux vues.

- **Activité** regroupe les exécutions locales et distantes dans « À traiter »,
  « En cours », « Reportées » et « Terminées ». Les filtres incluent la machine,
  le système, le déploiement et l’exécution. Une demande ouvre le bon fil.
  Le graphe reste accessible à la demande.
- **Déploiements** liste la machine, la version active, l’état, la dernière
  exécution et le prochain déclenchement. La fiche réunit historique, résultats,
  fichiers disponibles, consommation, connexions, permissions et réglages. Elle
  donne accès aux actions de gestion. Les programmations locales restent
  accessibles dans « Programmés » pendant l’évolution de cette vue.

| Geste | Conséquence |
| --- | --- |
| Lancer maintenant | Créer une exécution du déploiement actif sans déplacer la prochaine échéance. |
| Suspendre le déploiement | Bloquer les nouveaux départs, y compris les départs manuels. Les travaux déjà admis restent visibles et suivent leur cours. |
| Réactiver | Revérifier les prérequis et le mandat. Reprendre aux prochaines échéances sans rejouer la suspension volontaire. |
| Mettre à jour | Préparer une autre version, l’essayer si besoin, puis confirmer le changement pour les futurs départs. |
| Retirer le déploiement | Désactiver les déclenchements et révoquer le mandat. Indiquer les travaux encore actifs et le sort des données avant confirmation. La suppression de l’historique est une décision distincte. |

Suspendre une seule programmation laisse les autres déclenchements disponibles.
Les [gestes d’Operate](agentic-systems.md#37-gestes-sur-les-threads-et-les-exécutions)
gardent leur portée sur l’agent ou l’exécution.

La fiche distingue l’état du déploiement, la disponibilité de la machine et
l’état des exécutions. Un déploiement actif peut attendre sa prochaine échéance
sans aucun agent en cours de travail. Si la machine est injoignable, Operate
date le dernier état connu et attend sa confirmation avant d’annoncer le succès
d’une commande.

### Mettre à jour sans interrompre le travail

Enregistrer une nouvelle version dans Architect laisse tous les déploiements
inchangés. Operate propose la mise à jour par déploiement et affiche les écarts
de permissions, d’entrées, de modèles, de connexions et de compatibilité des données.
La cible vérifie la nouvelle version avant de remplacer la révision active en
une seule opération. Un échec laisse la précédente en service. Une mise à jour
conserve les données compatibles et respecte une éventuelle suspension. Les
exécutions déjà admises conservent leur version et leur configuration.

Le retour à une version conservée suit les mêmes vérifications. Si les données
persistantes sont incompatibles, expliquer le blocage et la migration ou la
restauration nécessaire. Revenir à une version antérieure n’annule aucun effet
déjà produit chez un tiers.

Le choix de version est manuel à l’étape 1. Une politique automatique ultérieure
ne pourra viser que la dernière version reçue et vérifiée de l’origine approuvée.
Operate devra indiquer la date de réception et demander un nouvel accord si
les permissions s’étendent ou si l’accord précédent devient invalide.

## Travailler sans application ouverte

### Déclenchements

| Mode | Comportement | Étape |
| --- | --- | --- |
| À la demande | Un appareil autorisé soumet une mission. Le serveur poursuit le travail après déconnexion. | 1 |
| Sur programmation | La machine déclenche une exécution par échéance admise, avec les entrées enregistrées. | 1 |
| Sur événement | Un connecteur, un webhook ou la fin d’un autre système apporte une nouvelle entrée. La cible vérifie l’origine, le droit, le format et l’identité de l’événement. Les livraisons répétées sont dédupliquées et les enchaînements bornés. | 2 |
| Conversation durable | Un message retrouve une conversation et le contexte explicitement conservé. Le serveur sollicite les agents quand un travail arrive, sans appel de modèle pendant l’inactivité. | 2 |

Une archive contient les ressources figées de la version. Une analyse quotidienne
doit récupérer les données du jour sur une source accessible à la cible.
Le précontrôle distingue les entrées enregistrées, les données à récupérer
et les éventuelles décisions humaines. Si la source attendue est indisponible,
le rapport signale l’échec ou la date des données effectivement utilisées.

### Horaires et incidents

Le planificateur du service enregistre dans SQLite la règle, le fuseau IANA
choisi par l’utilisateur, les entrées et le rattachement au déploiement.
Il calcule les échéances en UTC. Une réservation unique associe chaque
programmation à son échéance UTC. La version et la configuration effectives
sont fixées à l’admission de l’exécution.

- Les règles quotidiennes, hebdomadaires et mensuelles suivent l’heure locale du
  fuseau choisi. Une heure absente passe à la première heure valide suivante,
  une heure répétée utilise sa première occurrence et un jour mensuel absent est
  sauté. « Toutes les N heures » compte le temps écoulé depuis son ancre UTC.
- Après une indisponibilité, rattraper une seule fois la dernière échéance manquée
  ou ignorer les échéances passées selon le réglage. Distinguer une échéance
  manquée d’une demande déjà admise dont la réponse s’est perdue.
- Par défaut, si l’exécution précédente travaille encore ou attend une décision,
  ignorer le départ et en indiquer la raison. Le chevauchement explicite reste
  soumis aux limites du déploiement et de la machine.
- Chaque échéance laisse une trace consultable avec l’exécution correspondante
  ou la raison du départ ignoré, bloqué ou interrompu. Les incidents nécessitant
  une action apparaissent dans « À traiter ».

### Droits en l’absence du propriétaire

L’activation crée sur la machine une autorisation durable, appelée **mandat**,
qui lie le propriétaire, le déploiement, les déclenchements et les permissions
acceptées. Le mandat reste valide lorsque l’utilisateur ferme toutes les
applications. Dissocier un appareil bloque ses commandes. Révoquer le mandat
suspend les nouveaux départs du déploiement.

Lors d’une panne du relais, la machine poursuit les départs déjà autorisés dans
la limite de validité du mandat et de sa politique locale. Elle suspend les
départs à expiration et vérifie les révocations à la reconnexion. L’interface
signale une révocation distante encore en attente de confirmation. Une nouvelle
commande distante exige une autorisation valide. Le propriétaire conserve la
possibilité de suspendre ou d’arrêter le service localement.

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

Les rapports sont consultables dans Operate dès l’étape 1. Pour les fichiers
téléchargeables, limiter les lectures aux fichiers ordinaires sous la racine
de l’exécution. Vérifier les chemins et le type à l’ouverture, refuser les liens,
borner les transferts et vérifier la taille et l’empreinte de la copie.
L’envoi de fichiers à une exécution distante reste différé.

« Supprimer » et la purge automatique respectent les travaux encore actifs,
les références aux versions et les reçus nécessaires à la reprise. La suppression
d’une exécution terminée libère son dossier sans effacer la mémoire du déploiement.

### Connexions et permissions

Le serveur dispose d’un coffre utilisable après démarrage sans ouverture de
session graphique. Séparer l’identité Connect, les accès fournisseurs et les
secrets MCP. À l’étape 1, l’administrateur fournit les identifiants dédiés sur
la cible par saisie masquée ou par le gestionnaire de service. Le desktop
sélectionne des connexions autorisées et affiche leur état.

Les droits d’utilisation des connexions sont propres au déploiement. Ils
tiennent compte de son origine approuvée, de la destination MCP et du nom du
secret. Un identifiant de système importé ne suffit jamais à obtenir un accès.
La rotation conserve les références valides. Seul l’adaptateur ou le processus
autorisé reçoit la valeur nécessaire. SQLite conserve les références et leurs
générations. Exclure les valeurs des archives, journaux, événements, arguments
de commande, diagnostics et reçus.

Un futur dépôt de secret depuis le desktop exigera un droit distinct, un canal
chiffré de bout en bout vers la clé de la machine confirmée, une préparation
identifiée et un reçu par opération. Vérifier la génération attendue pour éviter
d’écraser une rotation concurrente.

### Limites et coûts

La machine fixe des plafonds pour les travaux simultanés, la durée, les ressources
de calcul, le stockage et les transferts. Chaque déploiement peut les resserrer,
fixer une durée de conservation et limiter la consommation par exécution.
Le serveur vérifie les limites avant chaque départ et pendant le travail. En cas
de limite atteinte, il refuse le départ ou arrête le travail concerné de façon
contrôlée et en explique la cause dans Operate.

La fiche indique les consommations mesurées et distingue coût estimé et coût
confirmé. Proposer un plafond de dépense uniquement si le fournisseur et le
suivi permettent de le faire respecter. Dans les autres cas, afficher les
limites réellement applicables, par exemple le nombre de requêtes ou la durée.

## Architecture commune

| Composant | Responsabilité |
| --- | --- |
| Macro Desktop | Architect garde la bibliothèque et prépare les versions. Operate présente les plans, recueille les accords et pilote les exécutions locales et distantes. |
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

| Action | Autorisation requise |
| --- | --- |
| Lister, consulter le journal, ouvrir un fil | Lecture sur l’instance et sur la ressource concernée |
| Répondre, envoyer un message, reprendre | Droit de réponse et état de l’interaction encore valide |
| Approuver une action | Droit d’approbation lié à la demande et à son échéance |
| Publier, tester, activer, mettre à jour, gérer les déclenchements | Droits sur la version et le déploiement, droit de lancement pour exécuter, accord sur le plan de la cible |
| Modifier une connexion, suspendre, retirer, arrêter, supprimer ou télécharger | Droit explicite pour le geste et contrôle de la ressource visée |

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
   validation aux essais, aux demandes manuelles et aux échéances pour les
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

La cible protège sa copie dès la publication. La bibliothèque d’origine réserve
la version pendant le transfert. Après confirmation de la publication, elle
peut libérer cette réservation tout en gardant la provenance et le lien vers
les déploiements. Les usages locaux continuent de protéger la version locale.
Une suppression dans Architect ne retire jamais un déploiement distant.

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

Les trois étapes décrivent la cible produit. Les lots suivants organisent la
première livraison autour de la preuve d’autonomie.

| Lot | Preuve attendue |
| --- | --- |
| 1. Operate entre deux appareils | Depuis un second desktop, consulter une exécution AgSDL, répondre, approuver et arrêter. Deux réponses concurrentes ne produisent qu’une décision. Vérifier la révocation et la reconnexion. |
| 2. Service Linux et association | Associer la machine, installer localement une version pour l’essai, redémarrer sans session graphique, retrouver le coffre et produire un rapport avec Argentic. Administrer le service localement pendant une panne du relais. |
| 3. Déclenchements autonomes | À 8 h Europe/Paris sur un serveur en UTC, tous les desktops éteints, lire les données du jour et conserver le rapport ou le motif d’échec. Vérifier changement d’heure, chevauchement, mandat expiré, redémarrage et perte du reçu. |
| 4. Déploiement depuis Architect | Refuser un transfert incomplet et une dépendance au portable. Tester puis activer deux déploiements de la même version. Vérifier la séparation des accès, mettre à jour un seul déploiement, garder les travaux en cours sur leur version et vérifier le retour arrière. |
| 5. Distribution auto-hébergée | Installer un paquet signé, vérifier les limites, la rotation des accès et la purge, effectuer une mise à jour et restaurer sur une autre machine sans double départ. Retirer un déploiement sans toucher à l’autre. |

À l’étape 2, vérifier qu’un événement livré deux fois crée un seul travail,
qu’une conversation inactive ne sollicite aucun modèle et que deux déploiements
ne peuvent pas lire leurs mémoires respectives sans partage autorisé. À l’étape 3,
rejouer la recette sur une instance gérée et éprouver la migration aller-retour.

### Points d’appui dans le dépôt

| Existant | Évolution nécessaire |
| --- | --- |
| [Moteur embarqué](../src-tauri/src/agsdl_host.rs), [lancement](../src-tauri/src/architect_launch/start.rs) et [adaptateur Tauri](../src-tauri/src/commands/agsdl_execution.rs) | Extraire les services communs et fournir sur la cible un catalogue de versions vérifiées, indépendant de la bibliothèque de l’auteur. |
| [Planificateur local](../src-tauri/src/architect_launch/schedule.rs) et [reprise](../src-tauri/src/architect_launch/recovery.rs) | Détacher le démarrage de Tauri, enregistrer le fuseau choisi et rapprocher les reçus. La reprise des agents actifs reste limitée. |
| [Catalogue Pilot](../src/services/macroPilot/desktopTaskCatalog.ts), [client Connect](../src/services/macroPilot/consumerTransport.ts) et [Operate](../src/services/operateInboxModel.ts) | Les tâches AgSDL sont exclues du catalogue actuel. Définir les lectures et commandes distantes, les négocier avec le relais et fournir un producteur Rust indépendant de l’interface. |
| [Transfert de conversations](../contracts/macro-pilot/v2/transfer-transit/contract.md) et [réception native](../src-tauri/src/db/connect_transfer/staging.rs) | Réutiliser les mécanismes de segmentation et de reprise adaptés aux archives avec un contrat de publication propre. |
| [Sauvegarde du profil](local-profile-backup.md) | La restauration desktop détache les accès et l’association. Qualifier la restauration autonome du serveur et des mandats. |

### Questions à trancher avant qualification

- Quelle architecture Linux, quel fournisseur et quel coffre permettent un démarrage sans intervention sous le compte de service ?
- Quels droits Connect et quelles garanties de confidentialité de bout en bout retenir pour les archives, les résultats et les fils ?
- Combien de temps un mandat reste-t-il valable sans relais et comment signaler au propriétaire le délai de prise en compte d’une révocation ?
- Comment libérer une réservation de transfert si la machine disparaît avant de confirmer la publication ?
- Quels plafonds et durées de conservation proposer par défaut, et quelles mesures de consommation chaque fournisseur garantit-il ?
