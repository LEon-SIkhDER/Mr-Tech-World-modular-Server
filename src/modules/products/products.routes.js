const express = require('express');
const {
    getProducts,
    getProductVariants,
    getPosProducts,
    getProductNamesAndIds,
    scanProductBarcode,
    getProductById,
    getProductCombinations,
    redirectProductCombinations,
    createProduct,
    updateProductStatus,
    updateProduct,
    deleteProduct
} = require('./products.controller');

const router = express.Router();

router.get("/products", getProducts);
router.get("/product/variants/:id", getProductVariants);
router.get("/products/pos", getPosProducts);
router.get("/products-name-id", getProductNamesAndIds);
router.get("/product/scan/barcode/:barcode", scanProductBarcode);
router.get("/product/:id", getProductById);
router.get("/product/:id/combinations", getProductCombinations);
router.get("/products/:id/combinations", redirectProductCombinations);
router.post("/product", createProduct);
router.patch("/product/:id/status", updateProductStatus);
router.patch("/products/:id", updateProduct);
router.patch("/product/:id", updateProduct);
router.delete("/product/:id", deleteProduct);

module.exports = router;
