const express = require('express');
const salesRoutes = require('../modules/sales/sales.routes');
const returnsRoutes = require('../modules/returns/returns.routes');
const overviewRoutes = require('../modules/overview/overview.routes');
const categoriesRoutes = require('../modules/categories/categories.routes');
const productsRoutes = require('../modules/products/products.routes');
const purchasesRoutes = require('../modules/purchases/purchases.routes');
const suppliersRoutes = require('../modules/suppliers/suppliers.routes');
const supplierPaymentsRoutes = require('../modules/supplierPayments/supplierPayments.routes');
const retailersRoutes = require('../modules/retailers/retailers.routes');
const exchangesRoutes = require('../modules/exchanges/exchanges.routes');
const usersRoutes = require('../modules/users/users.routes');

const router = express.Router();

router.use("/", salesRoutes);
router.use("/", returnsRoutes);
router.use("/", overviewRoutes);
router.use("/", categoriesRoutes);
router.use("/", productsRoutes);
router.use("/", purchasesRoutes);
router.use("/", suppliersRoutes);
router.use("/", supplierPaymentsRoutes);
router.use("/", retailersRoutes);
router.use("/", exchangesRoutes);
router.use("/", usersRoutes);

module.exports = router;
