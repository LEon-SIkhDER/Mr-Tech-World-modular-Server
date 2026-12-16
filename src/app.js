const express = require('express');
const cors = require('cors');
const routes = require('./routes');

const app = express();

// Enable CORS for frontend client communication and parse incoming JSON request bodies
app.use(express.json());
app.use(cors());

// Server health check route
app.get('/', (req, res) => {
    res.send('Hello World! Mr. Tech World API is running.');
});

app.use('/', routes);

module.exports = app;
