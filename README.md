# mSizer - MongoDB Sizing Tool

mSizer is a tool designed to collect critical information about an existing MongoDB cluster and generate automatic sizing recommendations for migrating to MongoDB Atlas. It also provides key talking points specific to the cluster, helping with the transition and sizing process.

## Data Collection Script

Cluster data is gathered by `getMongoSizingData_0.XX.js`. Two versions are kept in this repository:

| Version | File | Status |
| --- | --- | --- |
| **0.12** | `getMongoSizingData_0.11.js`| **Current — use this for all cases.** Adds sharded-cluster support and automatically detects the topology (sharded cluster vs. replica set / standalone). |
| 0.11 | `getMongoSizingData_0.11.js` | **Deprecated.** |

> [!WARNING]
> **Version 0.11 is deprecated.** It is retained only for backward compatibility and must be used **only when explicitly requested by the MongoDB team**. For every other case, use **version 0.12**, which supports sharded clusters and auto-detects the environment.
