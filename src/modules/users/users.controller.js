const { ObjectId } = require('mongodb');
const { getCollections } = require('../../config/db');
const { ROLE_TOKEN_CODES, generateSignUpToken } = require('../../utils/signUpToken');

const getUsers = async (req, res) => {
    const { userCollection } = getCollections();

    try {
        const { search, q, role } = req.query;
        const searchQuery = (search || q || '').trim();
        const roleFilter = (role || '').trim();

        const pipeline = [
            {
                $addFields: {
                    role: { $ifNull: ["$role", "staff"] }
                }
            }
        ];

        if (searchQuery) {
            const regex = new RegExp(searchQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            pipeline.push({
                $match: {
                    $or: [
                        { name: regex },
                        { email: regex },
                        { role: regex }
                    ]
                }
            });
        }

        if (roleFilter && roleFilter.toLowerCase() !== 'all') {
            const escapedRole = roleFilter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            pipeline.push({
                $match: {
                    role: new RegExp(`^${escapedRole}$`, 'i')
                }
            });
        }

        pipeline.push(
            {
                $lookup: {
                    from: "account",
                    let: { uid: "$_id", uidStr: { $toString: "$_id" } },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $or: [
                                        { $eq: ["$userId", "$$uid"] },
                                        { $eq: ["$userId", "$$uidStr"] }
                                    ]
                                }
                            }
                        },
                        {
                            $sort: {
                                updatedAt: -1,
                                createdAt: -1
                            }
                        },
                        {
                            $project: {
                                _id: 0,
                                providerId: 1
                            }
                        }
                    ],
                    as: "linkedAccounts"
                }
            },
            {
                $lookup: {
                    from: "session",
                    let: { uid: "$_id", uidStr: { $toString: "$_id" } },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $or: [
                                        { $eq: ["$userId", "$$uid"] },
                                        { $eq: ["$userId", "$$uidStr"] }
                                    ]
                                }
                            }
                        },
                        {
                            $project: {
                                _id: 0,
                                updatedAt: 1,
                                createdAt: 1,
                                expiresAt: 1
                            }
                        }
                    ],
                    as: "userSessions"
                }
            },
            {
                $project: {
                    name: { $ifNull: ["$name", ""] },
                    email: { $ifNull: ["$email", ""] },
                    image: { $ifNull: ["$image", null] },
                    role: { $ifNull: ["$role", "staff"] },
                    isBlock: { $ifNull: ["$isBlock", false] },
                    emailVerified: { $ifNull: ["$emailVerified", false] },
                    providers: {
                        $setUnion: [
                            {
                                $map: {
                                    input: "$linkedAccounts",
                                    as: "acc",
                                    in: "$$acc.providerId"
                                }
                            },
                            []
                        ]
                    },
                    lastLoginMethod: {
                        $ifNull: [
                            "$lastLoginMethod",
                            {
                                $let: {
                                    vars: {
                                        latestProvider: { $arrayElemAt: ["$linkedAccounts.providerId", 0] }
                                    },
                                    in: {
                                        $cond: [
                                            { $eq: ["$$latestProvider", "credential"] },
                                            "email",
                                            { $ifNull: ["$$latestProvider", null] }
                                        ]
                                    }
                                }
                            }
                        ]
                    },
                    hasActiveSession: {
                        $gt: [
                            {
                                $size: {
                                    $filter: {
                                        input: "$userSessions",
                                        as: "s",
                                        cond: {
                                            $or: [
                                                { $eq: [{ $ifNull: ["$$s.expiresAt", null] }, null] },
                                                { $gt: ["$$s.expiresAt", "$$NOW"] }
                                            ]
                                        }
                                    }
                                }
                            },
                            0
                        ]
                    },
                    lastActiveAt: {
                        $max: [
                            "$lastActiveAt",
                            {
                                $max: {
                                    $map: {
                                        input: "$userSessions",
                                        as: "s",
                                        in: { $ifNull: ["$$s.updatedAt", "$$s.createdAt"] }
                                    }
                                }
                            }
                        ]
                    },
                    createdAt: 1,
                    updatedAt: 1
                }
            },
            {
                $sort: { createdAt: -1, _id: -1 }
            }
        );

        const result = await userCollection.aggregate(pipeline).toArray();
        res.send(result);
    } catch (err) {
        console.error("Error fetching users:", err);
        res.status(500).send({ message: "Failed to fetch users" });
    }
};

const generateToken = async (req, res) => {
    const { userCollection, signupTokenCollection } = getCollections();

    try {
        const email = String(req.query.email || '').trim().toLowerCase();
        const role = String(req.query.role || '').trim().toLowerCase();

        if (!email) {
            return res.status(400).send({ message: "Email is required" });
        }

        if (!ROLE_TOKEN_CODES[role]) {
            return res.status(400).send({ message: 'Invalid role. Allowed roles are "admin" and "staff".' });
        }

        const escapedEmail = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const user = await userCollection.findOne(
            { email: new RegExp(`^${escapedEmail}$`, 'i') },
            { projection: { _id: 1, name: 1, email: 1, role: 1 } }
        );

        if (!user || String(user.role || '').trim().toLowerCase() !== 'admin') {
            return res.status(403).send({ message: "Forbidden: only admins can generate sign-up tokens" });
        }

        const createdAt = new Date();
        const expiresAt = new Date(createdAt.getTime() + 60 * 60 * 1000);
        const creator = {
            userId: String(user._id),
            name: user.name || '',
            email: user.email,
        };

        let token = null;
        for (let attempt = 0; attempt < 5; attempt++) {
            const candidate = generateSignUpToken(role, createdAt);
            try {
                await signupTokenCollection.insertOne({
                    token: candidate,
                    role,
                    status: 'active',
                    used: false,
                    usedAt: null,
                    usedBy: null,
                    createdAt,
                    expiresAt,
                    creator,
                });
                token = candidate;
                break;
            } catch (insertErr) {
                if (insertErr && insertErr.code === 11000 && attempt < 4) {
                    continue;
                }
                throw insertErr;
            }
        }

        res.send({ token, role, createdAt, expiresAt });
    } catch (err) {
        console.error("Error generating sign-up token:", err);
        res.status(500).send({ message: "Failed to generate token" });
    }
};

const compareToken = async (req, res) => {
    const { signupTokenCollection } = getCollections();

    try {
        const token = String(req.params.token || '').trim();
        if (!token) {
            return res.status(400).send({
                valid: false,
                status: 'invalid',
                message: 'Token is required',
            });
        }

        const tokenDoc = await signupTokenCollection.findOne({ token });
        if (!tokenDoc) {
            return res.status(404).send({
                valid: false,
                status: 'not_found',
                message: 'Invalid sign-up token',
            });
        }

        if (tokenDoc.status === 'revoked') {
            return res.status(410).send({
                valid: false,
                status: 'revoked',
                message: 'This sign-up token has been revoked',
            });
        }

        if (tokenDoc.used || tokenDoc.status === 'used') {
            return res.status(410).send({
                valid: false,
                status: 'used',
                message: 'This sign-up token has already been used',
                usedAt: tokenDoc.usedAt || null,
            });
        }

        if (tokenDoc.expiresAt && new Date(tokenDoc.expiresAt).getTime() <= Date.now()) {
            return res.status(410).send({
                valid: false,
                status: 'expired',
                message: 'This sign-up token has expired',
                expiresAt: tokenDoc.expiresAt,
            });
        }

        res.send({
            valid: true,
            status: 'valid',
            message: 'Token is valid',
            role: tokenDoc.role,
            createdAt: tokenDoc.createdAt,
            expiresAt: tokenDoc.expiresAt,
        });
    } catch (err) {
        console.error("Error verifying sign-up token:", err);
        res.status(500).send({
            valid: false,
            status: 'error',
            message: 'Failed to verify token',
        });
    }
};

const getTokens = async (req, res) => {
    const { signupTokenCollection } = getCollections();

    try {
        const roleFilter = String(req.query.role || '').trim();
        const statusFilter = String(req.query.status || '').trim();
        const now = new Date();

        const pipeline = [
            {
                $addFields: {
                    isExpired: {
                        $cond: [
                            { $and: [{ $ne: ["$expiresAt", null] }, { $lte: ["$expiresAt", now] }] },
                            true,
                            false
                        ]
                    },
                    status: {
                        $switch: {
                            branches: [
                                { case: { $eq: ["$status", "revoked"] }, then: "revoked" },
                                { case: { $or: [{ $eq: ["$used", true] }, { $eq: ["$status", "used"] }] }, then: "used" },
                                { case: { $and: [{ $ne: ["$expiresAt", null] }, { $lte: ["$expiresAt", now] }] }, then: "expired" }
                            ],
                            default: "active"
                        }
                    }
                }
            }
        ];

        if (roleFilter && roleFilter.toLowerCase() !== 'all') {
            const escapedRole = roleFilter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            pipeline.push({
                $match: {
                    role: new RegExp(`^${escapedRole}$`, 'i')
                }
            });
        }

        if (statusFilter && statusFilter.toLowerCase() !== 'all') {
            const escapedStatus = statusFilter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            pipeline.push({
                $match: {
                    status: new RegExp(`^${escapedStatus}$`, 'i')
                }
            });
        }

        pipeline.push({
            $sort: { createdAt: -1, _id: -1 }
        });

        const result = await signupTokenCollection.aggregate(pipeline).toArray();
        res.send(result);
    } catch (err) {
        console.error("Error fetching sign-up tokens:", err);
        res.status(500).send({ message: "Failed to fetch sign-up tokens" });
    }
};

const deleteToken = async (req, res) => {
    const { userCollection, signupTokenCollection } = getCollections();

    try {
        const identifier = String(req.params.id || '').trim();
        if (!identifier) {
            return res.status(400).send({ message: "Token identifier is required" });
        }

        const requesterEmail = String(req.query.email || '').trim().toLowerCase();
        if (requesterEmail) {
            const escapedEmail = requesterEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const requester = await userCollection.findOne(
                { email: new RegExp(`^${escapedEmail}$`, 'i') },
                { projection: { _id: 1, role: 1 } }
            );
            if (!requester || String(requester.role || '').trim().toLowerCase() !== 'admin') {
                return res.status(403).send({ message: "Forbidden: only admins can delete sign-up tokens" });
            }
        }

        const filter = ObjectId.isValid(identifier)
            ? { $or: [{ _id: new ObjectId(identifier) }, { token: identifier }] }
            : { token: identifier };

        const result = await signupTokenCollection.deleteOne(filter);
        if (!result.deletedCount) {
            return res.status(404).send({ message: "Token not found" });
        }

        res.send({
            acknowledged: result.acknowledged,
            deletedCount: result.deletedCount,
            message: "Token deleted successfully",
        });
    } catch (err) {
        console.error("Error deleting sign-up token:", err);
        res.status(500).send({ message: "Failed to delete sign-up token" });
    }
};

/** Validate an admin requester and resolve the target user while blocking self-targeting. */
async function authorizeAdminTargetAction(userCollection, { id, requesterEmail, actionLabel, selfErrorMessage }) {
    if (!id) {
        return { error: { status: 400, message: "User ID is required" } };
    }
    if (!requesterEmail) {
        return { error: { status: 401, message: "Unauthorized: requester email is required" } };
    }

    const escapedRequester = requesterEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const requester = await userCollection.findOne(
        { email: new RegExp(`^${escapedRequester}$`, 'i') },
        { projection: { _id: 1, email: 1, role: 1, isBlock: 1 } }
    );
    if (!requester || String(requester.role || '').trim().toLowerCase() !== 'admin' || requester.isBlock === true) {
        return { error: { status: 403, message: `Forbidden: only active admins can ${actionLabel}` } };
    }

    const filter = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id };
    const targetUser = await userCollection.findOne(filter, {
        projection: { _id: 1, email: 1, role: 1 },
    });
    if (!targetUser) {
        return { error: { status: 404, message: "User not found" } };
    }

    const isSameUser =
        String(targetUser._id) === String(requester._id) ||
        String(targetUser.email || '').trim().toLowerCase() === requesterEmail;
    if (isSameUser) {
        return { error: { status: 400, message: selfErrorMessage } };
    }

    return { filter, targetUser };
}

const updateUserRole = async (req, res) => {
    const { userCollection } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        const role = String(req.body?.role || '').trim().toLowerCase();
        const requesterEmail = String(req.body?.requesterEmail || req.query?.email || '').trim().toLowerCase();

        if (role !== 'admin' && role !== 'staff') {
            return res.status(400).send({ message: 'Invalid role. Allowed roles are "admin" and "staff".' });
        }

        const check = await authorizeAdminTargetAction(userCollection, {
            id,
            requesterEmail,
            actionLabel: 'update user roles',
            selfErrorMessage: 'You cannot demote or change your own role',
        });
        if (check.error) {
            return res.status(check.error.status).send({ message: check.error.message });
        }

        const { filter, targetUser } = check;
        const currentRole = String(targetUser.role || 'staff').trim().toLowerCase();
        if (currentRole === 'admin' && role === 'staff') {
            const adminCount = await userCollection.countDocuments({ role: /^admin$/i });
            if (adminCount <= 1) {
                return res.status(400).send({ message: "Cannot demote the last remaining admin" });
            }
        }

        const updatedResult = await userCollection.findOneAndUpdate(
            filter,
            { $set: { role, updatedAt: new Date() } },
            {
                returnDocument: 'after',
                projection: { _id: 1, name: 1, email: 1, role: 1, isBlock: 1, updatedAt: 1 },
            }
        );

        const updatedUser = updatedResult && (updatedResult._id ? updatedResult : updatedResult.value);

        res.send({
            acknowledged: true,
            modifiedCount: updatedUser ? 1 : 0,
            message: "User role updated successfully",
            user: updatedUser,
        });
    } catch (err) {
        console.error("Error updating user role:", err);
        res.status(500).send({ message: "Failed to update user role" });
    }
};

const updateUserBlockStatus = async (req, res) => {
    const { userCollection, sessionCollection } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        const isBlock = req.body?.isBlock;
        const requesterEmail = String(req.body?.requesterEmail || req.query?.email || '').trim().toLowerCase();

        if (typeof isBlock !== 'boolean') {
            return res.status(400).send({ message: "Invalid isBlock status. Expected true or false." });
        }

        const check = await authorizeAdminTargetAction(userCollection, {
            id,
            requesterEmail,
            actionLabel: 'update block status',
            selfErrorMessage: 'You cannot block your own account',
        });
        if (check.error) {
            return res.status(check.error.status).send({ message: check.error.message });
        }

        const { filter, targetUser } = check;
        if (isBlock === true && String(targetUser.role || '').trim().toLowerCase() === 'admin') {
            const activeAdminCount = await userCollection.countDocuments({
                role: /^admin$/i,
                isBlock: { $ne: true },
            });
            if (activeAdminCount <= 1) {
                return res.status(400).send({ message: "Cannot block the last active admin" });
            }
        }

        const updatedResult = await userCollection.findOneAndUpdate(
            filter,
            { $set: { isBlock, updatedAt: new Date() } },
            {
                returnDocument: 'after',
                projection: { _id: 1, name: 1, email: 1, role: 1, isBlock: 1, updatedAt: 1 },
            }
        );

        if (isBlock === true) {
            await sessionCollection.deleteMany({
                $or: [{ userId: targetUser._id }, { userId: String(targetUser._id) }],
            });
        }

        const updatedUser = updatedResult && (updatedResult._id ? updatedResult : updatedResult.value);

        res.send({
            acknowledged: true,
            modifiedCount: updatedUser ? 1 : 0,
            message: isBlock ? "User blocked successfully" : "User unblocked successfully",
            user: updatedUser,
        });
    } catch (err) {
        console.error("Error updating user block status:", err);
        res.status(500).send({ message: "Failed to update user block status" });
    }
};

module.exports = {
    getUsers,
    generateToken,
    compareToken,
    getTokens,
    deleteToken,
    updateUserRole,
    updateUserBlockStatus
};
