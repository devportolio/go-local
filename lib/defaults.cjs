'use strict';
// go-local's defaults for running gowish-api-v2 on one Mac, so it needs no .env file. OpenBao
// gives every service port 3000 and NODE_ENV=development, which is right inside the cluster;
// here the services need a port each to run side by side. A value in gowish-api-v2's .env
// still wins (USERS_SERVICE_PORT=3999, NODE_ENV=…).
const SERVICE_PORTS = {
  gateway: 3010,
  users: 3020,
  wishlists: 3030,
  cards: 3040,
  notifications: 3050,
  brands: 3060,
  tracking: 3070,
  activity: 3080,
  partners: 3090,
  creators: 3100,
  audiences: 3110,
  sharing: 3120,
  followers: 3130,
  'product-updates': 3140,
  'inspiration-consumers': 3150,
  reactions: 3160,
  search: 3180,
  products: 3190,
  recommendations: 3200,
  occasions: 3210,
  'product-reporting': 3220,
};

const NODE_ENV = 'local';

const portKey = (name) => `${name.toUpperCase().replace(/-/g, '_')}_SERVICE_PORT`;

// What the preload sets in each service's environment.
function environment() {
  const env = { NODE_ENV };
  for (const [name, port] of Object.entries(SERVICE_PORTS)) env[portKey(name)] = String(port);
  return env;
}

module.exports = { SERVICE_PORTS, NODE_ENV, portKey, environment };
