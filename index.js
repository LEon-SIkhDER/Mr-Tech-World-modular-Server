const path = require('path');
const dns = require('node:dns');
dns.setServers(["8.8.8.8", "8.8.4.4"]);
require('dotenv').config({ path: path.resolve(__dirname, '.env') });

const app = require('./src/app');
const { initDatabase } = require('./src/config/db');

const port = process.env.PORT || 5000;

initDatabase();

app.listen(port, () => {
    console.log(`Example app listening on port ${port}`);
});
