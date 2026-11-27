# Outil Train

Petite application web libre et non commerciale pour chercher un trajet ferroviaire, afficher les horaires et repérer les changements de train sur une carte. Le filtre Régional utilise les catégories de Transitous et écarte aussi les services à grande vitesse dont le nom est reconnaissable. Le classement reste tributaire des flux d’horaires.

## Utilisation

Saisir les noms des gares, la date et l’heure locale de départ, puis rechercher. Le premier résultat de la recherche de gares est utilisé par défaut. Si nécessaire, choisir une autre gare dans les listes, puis cliquer sur « Chercher ces trains ». Sélectionner un voyage pour afficher ses trains et son tracé. Les noms d’arrêts viennent des flux d’horaires.

## Hébergement

Publier ces fichiers à la racine d’un dépôt GitHub public. Dans Settings → Pages, choisir Deploy from a branch, puis main et / (root). Pour un essai local, servir le dossier par HTTP avec `python3 -m http.server --bind 127.0.0.1 8000`.

Les recherches sont envoyées directement par le navigateur à [Transitous](https://transitous.org/sources/). Le fond de carte provient d’[OpenStreetMap](https://www.openstreetmap.org/copyright). Le code de l’application est sous licence MIT. Leaflet conserve sa licence dans le dossier vendor. Contact via les issues de ce dépôt.
