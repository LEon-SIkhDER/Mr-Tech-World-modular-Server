const { MongoClient } = require('mongodb');
const ensureIndexes = require('./indexes');

let client = null;
let collections = null;

function getClient() {
    if (!client) {
        if (!process.env.URI) {
            throw new Error("Missing MongoDB connection string in process.env.URI");
        }
        client = new MongoClient(process.env.URI);
    }
    return client;
}

function getCollections() {
    if (!collections) {
        const db = getClient().db("Mr_Tech_World");
        collections = {
            db,
            categoryCollection: db.collection("categories"),
            productCollection: db.collection("products"),
            purchaseCollection: db.collection("purchases"),
            purchaseReturnCollection: db.collection("purchaseReturns"),
            returnCollection: db.collection("returns"),
            damagedItemCollection: db.collection("damagedItems"),
            supplierCollection: db.collection("suppliers"),
            supplierPaymentCollection: db.collection("supplierPayments"),
            retailerCollection: db.collection("retailers"),
            salesCollection: db.collection('sales'),
            userCollection: db.collection("user"),
            accountCollection: db.collection("account"),
            sessionCollection: db.collection("session"),
            signupTokenCollection: db.collection("signupTokens")
        };
    }
    return collections;
}

async function initDatabase() {
    try {
        const cols = getCollections();
        ensureIndexes(cols);
        console.log("You successfully connected to MongoDB!");
        return getClient();
    } catch (err) {
        console.error("MongoDB connection error:", err);
    }
}

module.exports = {
    getClient,
    getCollections,
    initDatabase
};
