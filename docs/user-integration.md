# User Integration Module

## 1. Purpose

The User Integration module provides authentication, session management, user-account creation, user lookup, and user deactivation for the multi-tenant CRM.

Module location: `src/modules/user-integration`

The module contains:

- `AuthController` and `AuthService` for login, refresh, and logout.
- `UsersController` and `UsersService` for user administration.
- `JwtStrategy` for validating access tokens.
- DTOs for login, refresh-token, and user-creation requests.
- `UserIntegrationModule` registration and dependency wiring.

The current implementation uses role-based access control (RBAC) and organization-based tenancy. A JWT carries the user's role and organization ID. User-management queries then apply organization and, for managers, team restrictions.

## 2. Roles

The `UserRole` enum currently contains these roles:

| Role | Operational responsibility | Current user-management power |
|---|---|---|
| `SUPER_ADMIN` | Highest organization administration role | Create `ADMIN` users, list all users in the organization, view any user in the organization, deactivate users |
| `ADMIN` | Organization administrator | Create `MANAGER` users, list all users in the organization, view any user in the organization, deactivate users |
| `MANAGER` | Team manager | Create `PRESALES`, `POSTSALES`, and `AGENT` users; list own direct reports; view self and own direct reports |
| `PRESALES` | Pre-sales staff | No user-management endpoints except authenticated access to a user record when the record is within the enforced scope. No role is allowed to create users |
| `POSTSALES` | Post-sales staff | No user-management endpoints except authenticated access to a user record when the record is within the enforced scope. No role is allowed to create users |
| `AGENT` | Sales agent | No user-management endpoints except authenticated access to a user record when the record is within the enforced scope. No role is allowed to create users |

There is no separate `OWNER`, `HR`, or role-management role in the current code.

## 3. Role-creation hierarchy

The service enforces the following creation matrix, independently of the controller decorator:

| Acting role | Roles that can be created | Roles that cannot be created |
|---|---|---|
| `SUPER_ADMIN` | `ADMIN` | `SUPER_ADMIN`, `MANAGER`, `PRESALES`, `POSTSALES`, `AGENT` |
| `ADMIN` | `MANAGER` | `SUPER_ADMIN`, `ADMIN`, `PRESALES`, `POSTSALES`, `AGENT` |
| `MANAGER` | `PRESALES`, `POSTSALES`, `AGENT` | `SUPER_ADMIN`, `ADMIN`, `MANAGER` |
| `PRESALES` | None | All roles |
| `POSTSALES` | None | All roles |
| `AGENT` | None | All roles |

This means that a `SUPER_ADMIN` does not currently create every role directly. Accounts are expected to be provisioned through the hierarchy:

```text
SUPER_ADMIN -> ADMIN -> MANAGER -> PRESALES / POSTSALES / AGENT
```

The matrix is implemented in `UsersService` as `CREATION_MATRIX` and is the final authority for account creation.

## 4. Database tables

### 4.1 `organizations`

Prisma model: `Organization`

This is the tenant boundary for the CRM.

| Column | Purpose |
|---|---|
| `id` | UUID primary key |
| `name` | Organization name |
| `createdAt` | Creation timestamp |
| `updatedAt` | Last-update timestamp |

Relevant relations:

- One organization has many `User` records.
- One organization has many `Lead` records.
- One organization has many `PlatformCredential` records.

User Integration uses `Organization` indirectly through `User.organizationId`. New users are always assigned to the acting user's organization; the request cannot choose another organization.

### 4.2 `users`

Prisma model: `User`

This is the primary table used by both authentication and user administration.

| Column | Purpose |
|---|---|
| `id` | UUID primary key and JWT subject (`sub`) |
| `organizationId` | Tenant foreign key to `organizations` |
| `email` | Login identifier; unique within an organization |
| `passwordHash` | Bcrypt password hash; never returned by user endpoints |
| `firstName` / `lastName` | Display and identity information |
| `role` | `UserRole` RBAC value |
| `isActive` | Controls whether login and token refresh are allowed |
| `createdById` | Optional self-reference to the user who created the account |
| `managerId` | Optional self-reference to the user's manager |
| `createdAt` / `updatedAt` | Audit timestamps |

Constraints and indexes:

- `organizationId` + `email` is unique.
- `organizationId` + `role` is indexed.
- `managerId` is indexed.
- Email is normalized to lowercase before lookup and creation.

Important relations:

- `organization`: tenant owner.
- `createdBy` and `createdUsers`: account-provisioning chain.
- `manager` and `directReports`: team hierarchy.
- `refreshTokens`: sessions owned by the user.
- `assignedLeads` and `activityLogs`: relations owned by other CRM modules.

### 4.3 `refresh_tokens`

Prisma model: `RefreshToken`

This table stores server-side session state for refresh-token rotation.

| Column | Purpose |
|---|---|
| `id` | UUID primary key |
| `userId` | Foreign key to `users`; cascade-deleted with the user |
| `tokenHash` | SHA-256 hash of the opaque refresh token; raw token is not stored |
| `expiresAt` | Expiration timestamp |
| `revoked` | Whether the token can still be used |
| `createdAt` | Session creation timestamp |

`userId` is indexed. A refresh token is accepted only when its user ID, hash, `revoked = false`, and expiration are valid.

### 4.4 Related tables not directly queried by this module

The following tables are connected to `User` or `Organization` in Prisma but are currently owned by other modules:

| Table | Relationship | Current owner |
|---|---|---|
| `leads` | Organization leads and user assignees | Lead Ingestion |
| `lead_activity_logs` | User who performed a lead activity | Lead Ingestion |
| `platform_credentials` | Organization portal credentials | Lead Ingestion |

`User Integration` does not currently read or write these tables. They are listed because their foreign-key relations appear in the same Prisma schema and affect the broader user/organization data model.

## 5. API endpoints

Base path: `/`

Swagger documentation is exposed at `/api/docs` when the application is running.

### 5.1 Authentication endpoints

These endpoints are public and do not use `JwtAuthGuard` or `RolesGuard`.

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/auth/login` | Public | Validate email/password and issue an access-token and refresh-token pair |
| `POST` | `/auth/refresh` | Public, refresh token required | Rotate a valid refresh token and issue a new pair |
| `POST` | `/auth/logout` | Public, refresh token required | Revoke the supplied refresh token |

#### `POST /auth/login`

Request body:

```json
{
  "email": "admin@demorealty.com",
  "password": "Admin@123"
}
```

Success response contains:

- `accessToken`: signed JWT.
- `refreshToken`: opaque token whose hash is stored in `refresh_tokens`.
- `expiresIn`: configured access-token lifetime, default `15m`.
- `user`: `id`, `email`, names, `role`, and `organizationId`.

Login only considers users where `isActive = true`. Invalid email and invalid password return the same `401 Unauthorized` message.

#### `POST /auth/refresh`

Request body:

```json
{
  "refreshToken": "<opaque-refresh-token>"
}
```

The token must have the format `<base64url-user-id>.<random-value>`. The server hashes the complete token, finds the matching non-revoked database record, checks expiration and user activity, revokes the old record, and issues a new access/refresh pair.

#### `POST /auth/logout`

Request body is the same as refresh. The matching non-revoked token is marked revoked. The response is:

```json
{
  "success": true
}
```

`success` is `false` when no matching active token was found.

### 5.2 User-management endpoints

All user endpoints use:

```text
Authorization: Bearer <access-token>
```

The controller applies `JwtAuthGuard` and `RolesGuard` at class level.

| Method | Endpoint | Allowed roles | Effective scope |
|---|---|---|---|
| `POST` | `/users` | `SUPER_ADMIN`, `ADMIN`, `MANAGER` | Organization of the caller; created role is further restricted by the creation matrix |
| `GET` | `/users` | `SUPER_ADMIN`, `ADMIN`, `MANAGER` | Admins and super admins: all users in caller organization; managers: own direct reports |
| `GET` | `/users/:id` | Any authenticated role | User must be in caller organization; managers may see only themselves or direct reports |
| `PATCH` | `/users/:id/deactivate` | `SUPER_ADMIN`, `ADMIN` | Target must be in caller organization; account is set inactive |

#### `POST /users`

Request body fields:

```json
{
  "email": "agent@demorealty.com",
  "password": "StrongPass@123",
  "firstName": "Jane",
  "lastName": "Doe",
  "role": "AGENT",
  "managerId": "optional-manager-id"
}
```

Behavior:

1. The service checks the acting role against `CREATION_MATRIX`.
2. The new account receives the actor's `organizationId`.
3. A manager creating a user automatically sets that user's `managerId` to the actor's ID.
4. For non-managers, a supplied `managerId` must identify a user in the same organization.
5. The email is lowercased and checked for an organization-level duplicate.
6. The password is hashed with bcrypt using 12 salt rounds.
7. `createdById` is set to the actor's ID.
8. The response excludes `passwordHash`.

#### `GET /users`

- `SUPER_ADMIN` and `ADMIN` receive every user in their organization.
- `MANAGER` receives only users whose `managerId` equals the manager's ID.
- `PRESALES`, `POSTSALES`, and `AGENT` are rejected by the controller role guard.
- Results are ordered by newest `createdAt` first.
- `passwordHash` is removed from every result.

#### `GET /users/:id`

This endpoint has no method-level `@Roles` decorator, so every authenticated role can reach the service. The service then enforces:

- Cross-organization access is rejected as `404 Not Found`.
- A manager may view the manager's own record and direct reports only.
- Other authenticated roles may view any user in their organization, subject to the current implementation.
- `passwordHash` is removed from the response.

#### `PATCH /users/:id/deactivate`

Only `SUPER_ADMIN` and `ADMIN` pass the route guard. The service also checks the role before setting `isActive = false`.

Deactivation is a soft action:

- The user row remains in `users`.
- Existing access tokens are not actively revoked by this endpoint; they remain usable until their JWT expiration unless another guard checks current user state.
- Refresh is blocked because refresh checks `isActive` before issuing a new token pair.

## 6. Authentication and authorization flow

### 6.1 Login flow

```text
Client
  -> POST /auth/login
  -> AuthService lowercases email and finds active user
  -> bcrypt compares submitted password with users.passwordHash
  -> JWT access token is signed with user id, email, role, organizationId
  -> RefreshToken row is created with SHA-256 tokenHash
  <- accessToken + refreshToken + user summary
```

The access-token payload is:

```json
{
  "sub": "user-id",
  "email": "user@example.com",
  "role": "MANAGER",
  "organizationId": "organization-id"
}
```

Default configuration values are:

| Setting | Default |
|---|---|
| Access-token lifetime | `15m` |
| Refresh-token lifetime | `7d` |
| Access-token secret | `dev-access-secret` |

Production deployments should override the default secrets and expiration values through configuration.

### 6.2 Protected-request flow

```text
Client sends Authorization: Bearer <access-token>
  -> JwtAuthGuard extracts and verifies the JWT
  -> JwtStrategy maps payload to AuthenticatedUser
  -> RolesGuard checks endpoint metadata, when present
  -> Controller calls the service
  -> Service applies organization/team and business-rule checks
  -> Response is returned, with passwordHash removed where user data is returned
```

`AuthenticatedUser` contains:

- `userId`
- `email`
- `role`
- `organizationId`

### 6.3 Refresh flow

```text
Client sends refreshToken
  -> Token is split into encoded user ID and random value
  -> Complete raw token is SHA-256 hashed
  -> Matching active RefreshToken row is located
  -> Expiration and active-user checks run
  -> Existing row is revoked
  -> New access token and refresh token are issued
```

This is one-time rotation: a successfully used refresh token cannot be used again.

## 7. Current access-control layers

### Route-level RBAC

`RolesGuard` reads roles from the `@Roles(...)` decorator. If an endpoint has no required roles, the guard allows it after authentication. If the user's role is not listed, it returns `403 Forbidden`.

### Authentication

`JwtAuthGuard` requires a valid, non-expired JWT for the user controller. Missing, invalid, or expired access tokens return `401 Unauthorized`.

### Organization isolation

All newly created users use `actor.organizationId`. User lookup and user deactivation validate that the target belongs to the actor's organization.

### Manager team isolation

Managers are restricted to:

- Listing direct reports only.
- Viewing themselves or direct reports only.
- Creating users whose `managerId` is automatically their own ID.

### Service-level defense in depth

The user service repeats important authorization checks, especially creation-role validation and deactivation-role validation. This prevents the business rule from depending only on controller metadata.

## 8. Error behavior

Common outcomes are:

| Situation | Expected result |
|---|---|
| Missing or invalid access token | `401 Unauthorized` |
| Valid token with insufficient route role | `403 Forbidden` |
| Invalid login credentials | `401 Unauthorized` |
| Malformed refresh token | `401 Unauthorized` for refresh; `400 Bad Request` for logout |
| Expired, revoked, or unknown refresh token | `401 Unauthorized` on refresh |
| Inactive user attempts login | `401 Unauthorized` |
| Duplicate email in organization | `409 Conflict` |
| Invalid same-organization manager reference | `400 Bad Request` |
| User target outside organization | `404 Not Found` |
| Manager accesses another team | `403 Forbidden` |
| Disallowed role creation | `403 Forbidden` |

Global validation uses a `ValidationPipe` with `whitelist`, `forbidNonWhitelisted`, and transformation enabled. Unknown request properties are rejected.

## 9. Current limitations and implementation notes

These are current behaviors, not proposed permissions:

1. There is no endpoint to update a user's profile, password, role, manager, or active status back to `true`.
2. There is no endpoint to revoke all sessions for a user or revoke all refresh tokens during deactivation.
3. Existing access JWTs are not checked against the database after issuance. A deactivated user may continue using an unexpired access token until it expires.
4. `GET /users/:id` is available to every authenticated role. Its service-level organization check protects tenant boundaries, but non-manager staff can view any user in their own organization under the current code.
5. `SUPER_ADMIN` can create only `ADMIN`, and `ADMIN` can create only `MANAGER`; the service does not provide a direct super-admin override.
6. `managerId` is optional in the DTO. Managers are automatically assigned as the manager when they create an account. For admin or super-admin creation, the service validates a supplied manager ID but does not require one for every subordinate role.
7. The logout endpoint is not tied to the access-token identity; possession of a valid refresh token is sufficient to revoke that refresh-token record.
8. The module does not directly manage `PlatformCredential`, leads, or lead activity records.

## 10. Seeded accounts

The Prisma seed creates a demo organization and these accounts:

| Role | Email |
|---|---|
| `SUPER_ADMIN` | `superadmin@demorealty.com` |
| `ADMIN` | `admin@demorealty.com` |

The passwords are defined in `prisma/seed.ts`. They are demo credentials only and must not be reused in a production environment.

## 11. Source references

- Controllers: `src/modules/user-integration/controllers/auth.controller.ts`, `src/modules/user-integration/controllers/users.controller.ts`
- Services: `src/modules/user-integration/services/auth.service.ts`, `src/modules/user-integration/services/users.service.ts`
- JWT strategy: `src/modules/user-integration/services/jwt.strategy.ts`
- Guards: `src/common/guards/jwt-auth.guard.ts`, `src/common/guards/roles.guard.ts`
- Decorators: `src/common/decorators/current-user.decorator.ts`, `src/common/decorators/roles.decorator.ts`
- Data model: `prisma/schema.prisma`
- Seed data: `prisma/seed.ts`
