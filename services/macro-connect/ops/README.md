# Raccorder le relais au service de comptes

Ces exemples visent un premier hôte Linux avec systemd, Nginx et **un seul
processus de relais par base**. Ils ne créent aucun compte système et
n’installent aucun service. Le service de comptes doit fournir le statut et
la transmission durable des suppressions, comme dans sa révision `ca85c8d33`.

## Une adresse pour Desktop

Dans un bloc `http` Nginx dédié, inclure [edge.conf](edge.conf) puis la copie
adaptée de `ops/nginx/pilot.conf.example` du service de comptes. Remplacer les
noms, ports et certificats d’exemple. Vérifier la configuration avec `nginx -t`
avant d’activer l’écoute. Conserver les deux serveurs applicatifs sur la boucle
locale. Seule l’écoute HTTPS publique doit être joignable depuis les clients.

| Adresse | Destination |
| --- | --- |
| Origine publique, `/pilot/v1/`, négociation et requêtes de compte | Comptes sur `127.0.0.1:3000` |
| Même origine, `/pilot/v2/macro-server` et ses routes | Relais sur `127.0.0.1:8787`, délais du proxy de 75 s |
| Origine interne, `POST /internal/v1/account-status` | Comptes via une écoute TLS réservée à la boucle locale |
| Confirmation de suppression | Socket Unix privé entre les deux services |

La protection de débit fournie est un point de départ pour le pilote.
Ajuster le seuil selon les appels internes à `/me` et au statut et les postes
derrière une adresse commune. Surveiller les codes 429 et 5xx par service.
Le journal `logs/macro-services.log`, sous le préfixe de Nginx, contient
uniquement date, service, code et durée. Prévoir un répertoire protégé et une
rotation. Vérifier les journaux hérités et ceux de tout autre intermédiaire.
Les erreurs Nginx peuvent inclure l’URL. L’exemple écarte leur détail pour
les requêtes et conserve le contrôle de démarrage séparé.

## Deux identités système

Utiliser des comptes Unix distincts. Réserver le groupe `macro-deletion` au
relais et au processus de comptes chargé des suppressions. Ce dernier peut
recevoir ce groupe via `SupplementaryGroups=macro-deletion`. Toute personne
qui rejoint ce groupe peut confirmer un retrait définitif.

- Adapter [l’unité du relais](macro-connect.service.example) au chemin de Bun
  et à la copie en lecture seule de Macro, dépendances et contrats compris.
  Le dossier de la base appartient au relais en `0700`. Son dossier d’exécution
  en `0750` contient uniquement le socket en `0660`.
- Fournir aux deux programmes la même valeur de statut, 32 octets aléatoires
  en base64url sans remplissage. L’unité du relais lit ce secret via
  `LoadCredential`. Côté comptes, indiquer un fichier privé distinct en `0600`
  dans `MACRO_CONNECT_STATUS_TOKEN_FILE`. Garder la clé du service de comptes
  et la clé de remplacement du relais séparées de ce secret.
- Définir côté comptes `MACRO_PILOT_ORIGIN` à l’origine publique,
  `MACRO_TRUSTED_PROXY_IPS=127.0.0.1` et `MACRO_CONNECT_DELETION_COMMAND`
  au chemin absolu du [programme de transmission](../README.md#raccorder-la-suppression-dun-compte).
  Garder ce programme et les données de comptes hors du dépôt.

Exemple de `/etc/macro-connect/relay.env` à adapter aux certificats et aux
adresses de l’exploitant. Les trois origines sont canoniques, sans barre finale.
Le nom interne doit résoudre sur la boucle locale.

```ini
MACRO_CONNECT_ORIGIN=https://pilot.example.invalid:8443
MACRO_CONNECT_ACCOUNT_ORIGIN=https://pilot.example.invalid:8443
MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN=https://accounts.internal.example.invalid:8444
MACRO_CONNECT_ACCOUNT_STATUS_CA=/etc/macro-connect/internal-ca.pem
```

Conserver ce fichier sous le contrôle de l’exploitant. Une variable de
`EnvironmentFile` remplace celle de l’unité. Garder les chemins privés et
`MACRO_CONNECT_MODE=production` dans l’unité. Si l’autorité publique ne figure
pas parmi celles de Bun, indiquer aussi `MACRO_CONNECT_ACCOUNT_CA`.

## Vérifier avant une ouverture

Exécuter le [parcours local avec Nginx](../README.md#identité). Il démarre
les programmes directement et remplace GitHub. Vérifier ensuite en préproduction
les comptes système, les certificats, la persistance après redémarrage,
l’autorisation GitHub et la surveillance des échecs. Pour chaque retrait,
distinguer la réception par le relais, l’accusé de l’instance puis la purge
après le délai annoncé. Une réponse de `/me` seule ne permet aucune purge.
