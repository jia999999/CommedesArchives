# COMMEdesARCHIVES — base de données et photos sur Cloudflare

Ce dossier remplace AppSheet et Google Drive par une solution qui t'appartient,
gratuite tant que les photos tiennent dans 10 Go :

| Brique | Rôle | Gratuit jusqu'à |
|---|---|---|
| **D1** (base SQL) | les fiches articles | 500 Mo par base (des dizaines de milliers d'articles) |
| **R2** (stockage) | les photos : original + version web + miniature | 10 Go/mois, bande passante illimitée et gratuite |
| **Worker** (programme) | l'API lue par le site + la page `/admin` | 100 000 requêtes/jour |

Au-delà de 10 Go de photos, R2 coûte environ 0,015 à 0,0185 $ par Go et par mois (hausse annoncée pour 2027), soit plus de 100 Go pour 2 €.

## Ce qui change au quotidien

- Pour ajouter un article : `https://<ton-worker>.workers.dev/admin`, depuis l'ordinateur ou le téléphone.
- **L'original est conservé tel quel**, en pleine qualité. Le navigateur crée en plus une
  version web (2000 px) et une miniature (700 px) en WebP, que le site affiche.
- Les originaux ne sont **jamais** donnés par l'API publique. On les ouvre depuis `/admin` (bouton « Original »),
  avec un jeton dérivé du mot de passe : changer le mot de passe rend les anciens liens invalides.
- Les visiteurs ne peuvent que lire. Ajouter, modifier ou supprimer demande le mot de passe administrateur.

---

## Déploiement depuis le navigateur (aucune installation)

1. **R2** : dans le tableau de bord Cloudflare, ouvre R2 et active-le. Le compartiment `cdgimage` est utilisé.
2. **Base D1** : *Stockage et bases de données → D1 → Créer une base de données*, nom `commedesarchives`.
   Copie son identifiant (*Database ID*) dans `wrangler.toml`, à la place de `A_REMPLACER_PAR_L_ID_DE_TA_BASE`.
   Les tables sont créées automatiquement au premier lancement.
3. **Worker** : *Workers & Pages → Créer → Importer un dépôt*, puis choisis GitHub et `CommedesArchives`.
   - Nom du projet : `commedesarchives-api` (il doit être identique au `name` de `wrangler.toml`)
   - Branche : `cloudflare-migration`
   - Répertoire racine (*Root directory / Path*) : `backend`
   - Commande de déploiement : `npx wrangler deploy` (valeur par défaut)
4. **Mot de passe** : dans le Worker, *Paramètres → Variables et secrets → Ajouter*, type **Secret**,
   nom `ADMIN_PASSWORD`, et choisis un mot de passe long.
5. Ouvre `https://commedesarchives-api.<ton-sous-domaine>.workers.dev/admin`.

Chaque envoi de code sur la branche redéploie le Worker automatiquement.

## Déploiement en ligne de commande (alternative)

Il faut **Node.js** sur ton ordinateur (https://nodejs.org, version LTS) et un terminal ouvert dans ce dossier `backend`.

### 1. Compte Cloudflare
Crée un compte gratuit sur https://dash.cloudflare.com. Ouvre ensuite **R2** dans le menu
et active-le. Cloudflare demande une carte bancaire pour activer R2, même dans l'offre gratuite.
Rien n'est prélevé tant que tu restes sous les limites.

### 2. Installer les outils
```bash
npm install
npx wrangler login        # ouvre le navigateur pour autoriser l'accès à ton compte
```

### 3. Créer la base et le stockage
```bash
npx wrangler d1 create commedesarchives
```
Copie le `database_id` affiché dans `wrangler.toml`, à la place de `A_REMPLACER_PAR_L_ID_DE_TA_BASE`.
Les photos vont dans le compartiment R2 `cdgimage`, déjà créé. Pour en utiliser un autre, change
`bucket_name` dans `wrangler.toml`.

### 4. Choisir le mot de passe administrateur
```bash
npx wrangler secret put ADMIN_PASSWORD
```
Choisis-le long, par exemple quatre ou cinq mots. Il n'est écrit dans aucun fichier.

### 5. Mettre en ligne
```bash
npm run deploy
```
Wrangler affiche l'adresse, par exemple `https://commedesarchives-api.ton-nom.workers.dev`.
Ouvre `…/admin` et connecte-toi pour vérifier.

### 6. Importer les données AppSheet
```bash
APPSHEET_KEY="ta-clé-AppSheet" \
API_URL="https://commedesarchives-api.ton-nom.workers.dev" \
ADMIN_PASSWORD="ton-mot-de-passe" \
npm run migrate -- --dry-run      # test : affiche ce qui sera importé, n'envoie rien
```
Si la liste est correcte, relance la commande sans `-- --dry-run`. Le script :
- lit chaque ligne de la table AppSheet, puis télécharge ses photos depuis Drive ou AppSheet ;
- envoie les originaux et crée les versions web (via `sharp`, installé par `npm install`) ;
- **ne modifie rien côté AppSheet** ;
- peut être relancé sans risque : les articles déjà importés sont ignorés ;
- liste à la fin les photos qui n'ont pas pu être récupérées, à ajouter à la main dans `/admin`.

Sous Windows (PowerShell), définis les variables d'abord :
`$env:APPSHEET_KEY="..."; $env:API_URL="..."; $env:ADMIN_PASSWORD="..."; npm run migrate`

### 7. Brancher le site
Dans `index.html` et `catalogue-api.html`, remplace l'adresse de cette ligne par celle de ton Worker :
```js
const API_URL = 'https://commedesarchives-api.VOTRE-SOUS-DOMAINE.workers.dev';
```
Une fois le site vérifié, **régénère ou désactive la clé AppSheet**. L'ancienne clé est
publique : elle reste dans l'historique Git du dépôt.

Optionnel : dans `wrangler.toml`, mets `ALLOWED_ORIGIN` à l'adresse de ton site
(par exemple `https://jia999999.github.io`) pour que seul ton site puisse appeler l'API depuis un navigateur.

---

## Sauvegardes (recommandé une fois par mois)

- **Base** : `npm run db:backup` produit `sauvegarde-base.sql`, un fichier SQL standard
  lisible par n'importe quelle base SQLite. D1 garde aussi un historique des 7 derniers jours (« Time Travel »).
- **Photos** : R2 est compatible S3. Un outil comme [rclone](https://rclone.org) copie tout le
  bucket sur ton ordinateur ou un disque (`rclone sync r2:cdgimage ./photos`).

Tes données sont dans des formats standard : tu peux quitter Cloudflare quand tu veux.

## Si le site devient très fréquenté

Chaque image affichée passe par le Worker et compte dans les 100 000 requêtes par jour,
soit environ 1 500 à 2 000 visites quotidiennes de l'accueil. Si tu approches cette limite :
relie un nom de domaine à ton bucket R2 (R2 → bucket → Settings → Custom Domains), puis
indique-le dans `PUBLIC_PHOTOS_URL` (`wrangler.toml`) et redéploie. Les images seront alors
servies directement par R2, sans limite de requêtes et toujours sans frais de bande passante.

---

## Pour développer

```bash
npm test                                                             # tests automatiques (API + migration)
node --no-warnings --import ./test/register.mjs test/dev-server.mjs  # démo locale sans compte Cloudflare
```
La démo locale tourne sur http://localhost:8787/admin (mot de passe `motdepasse-test`) et
http://localhost:8787/site/ pour le site. Les données sont en mémoire et disparaissent à l'arrêt.

### Structure
```
backend/
  wrangler.toml                         configuration Cloudflare
  schema.sql                            tables articles + photos
  src/index.js                          le Worker (API)
  src/admin.html                        la page d'administration
  migration/migrate-from-appsheet.mjs   import depuis AppSheet
  test/                                 tests et serveur de démo local
```
