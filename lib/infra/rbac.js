import { cacheGet, cacheSet, cacheDelPrefix } from './redisClient.js';

const ROLE_ALIASES = {
  staff: 'sales',
  designer: 'production',
};

export const VALID_ROLES = ['owner', 'manager', 'sales', 'production', 'dispatch', 'viewer'];

export function normalizeRole(role) {
  const clean = String(role || 'owner').trim().toLowerCase();
  const mapped = ROLE_ALIASES[clean] || clean;
  return VALID_ROLES.includes(mapped) ? mapped : 'viewer';
}

export async function getPermissionsForRole(pool, roleRaw) {
  const role = normalizeRole(roleRaw);
  const cached = await cacheGet(`rbac:role:${role}`);
  if (cached) return cached;

  if (!pool) return role === 'owner' ? ['*'] : [];
  const { rows } = await pool.query(
    `SELECT p.key FROM role_permissions rp
     JOIN permissions p ON p.id = rp.permission_id
     WHERE rp.role_id = $1`,
    [role]
  );
  const keys = rows.map((r) => r.key);
  await cacheSet(`rbac:role:${role}`, keys, 300);
  return keys;
}

export function invalidateRbacCache() {
  return cacheDelPrefix('rbac:role:');
}

export function requirePermission(poolGetter, permissionKey) {
  return async (req, res, next) => {
    try {
      const actor = req.admin || req.user;
      if (!actor) return res.status(401).json({ error: 'Authentication required.' });
      const role = normalizeRole(actor.role || actor.roleId || 'owner');
      if (role === 'owner') return next();
      const perms = await getPermissionsForRole(poolGetter(), role);
      if (perms.includes('*') || perms.includes(permissionKey)) return next();
      return res.status(403).json({ error: `Role "${role}" does not have permission: ${permissionKey}` });
    } catch (err) {
      next(err);
    }
  };
}
