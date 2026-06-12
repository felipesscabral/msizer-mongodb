var _version = "0.12";

(function () {
  "use strict";
})();

// // Convert NumberLongs to strings to save precision
function longmangle(n) {
  if (!n instanceof NumberLong) return null;
  var s = n.toString();
  s = s.replace("NumberLong(", "").replace(")", "");
  if (s[0] == '"') s = s.slice(1, s.length - 1);
  return s;
}

// For use in JSON.stringify to properly serialize known types
function jsonStringifyReplacer(k, v) {
  if (v instanceof ObjectId) return { $oid: v.valueOf() };
  if (v instanceof NumberLong) return { $numberLong: longmangle(v) };
  if (v instanceof NumberInt) return v.toNumber();
  // Chunk bounds frequently contain MinKey/MaxKey
  if (v !== null && typeof v === "object" && v._bsontype === "MinKey")
    return { $minKey: 1 };
  if (v !== null && typeof v === "object" && v._bsontype === "MaxKey")
    return { $maxKey: 1 };
  // Re-encode Date-derived ISO strings as { $date }. JSON.stringify calls
  // Date.prototype.toJSON() before the replacer, so real dates arrive here as a
  // FULL ISO-8601 datetime (e.g. "2025-01-23T00:00:00.000Z"). Match only that
  // strict shape — never bare date-like identifiers such as a database/collection
  // literally named "2025-01-23", which must stay a plain string. The $ check
  // prevents recursion into our own { $date } wrapper.
  if (
    typeof v === "string" &&
    k.startsWith("$") == false &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.test(v)
  ) {
    try {
      iso = ISODate(v);
      return { $date: iso.valueOf() };
    } catch (e) {
      // Nothing to do here, we'll get the return at the end
    }
  }
  return v;
}

function printInfo(message, command) {
  var result = false;

  try {
    result = command();
    err = null;
  } catch (err) {
    if (!_printJSON) {
      print("Error running '" + command + "':");
      print(err);
    } else {
      throw "Error running '" + command + "': " + err;
    }
  }

  _output[message] = result;
  if (!_printJSON) printjson(result);
  return result;
}

function printServerInfo() {
  serverinfo = db.serverStatus();

  printInfo("serverInfo", function () {
    returnObj = {};
    try {
      returnObj = {
        binary: db.serverBuildInfo().modules[0]
          ? db.serverBuildInfo().modules[0]
          : "community",
        version: serverinfo.version,
        storageEngine:
          serverinfo.storageEngine && serverinfo.storageEngine.name,
        numCores: db.hostInfo().system && db.hostInfo().system.numCores,
        uptimeSec: serverinfo.uptime,
        pageFaults: serverinfo.extra_info && serverinfo.extra_info.page_faults,
        connections: serverinfo.connections,
        catalogStats: serverinfo.catalogStats,
        memSizeMB:
          db.hostInfo().system.memSizeMB instanceof NumberLong
            ? db.hostInfo().system.memSizeMB.toNumber()
            : db.hostInfo().system.memSizeMB,
        wiredtigerCacheSize:
          serverinfo.wiredTiger &&
          serverinfo.wiredTiger.cache &&
          serverinfo.wiredTiger.cache["maximum bytes configured"],
        bytesCurrentlyInCache:
          serverinfo.wiredTiger &&
          serverinfo.wiredTiger.cache &&
          serverinfo.wiredTiger.cache["bytes currently in the cache"],
        defaultReadConcern:
          serverinfo.defaultRWConcern &&
          serverinfo.defaultRWConcern.defaultReadConcern,
        defaultWriteConcern:
          serverinfo.defaultRWConcern &&
          serverinfo.defaultRWConcern.defaultWriteConcern,
        indexStats: serverinfo.indexStats,
        transactions: serverinfo.transactions,
      };
      returnObj.network = {
        bytesIn: serverinfo.network && serverinfo.network.bytesIn,
        bytesOut: serverinfo.network && serverinfo.network.bytesOut,
        compression: serverinfo.network && serverinfo.network.compression,
      };
      returnObj.metrics = {
        opcounters: serverinfo.opcounters,
        document: serverinfo.metrics && serverinfo.metrics.document,
        text:
          serverinfo.metrics &&
          serverinfo.metrics.operatorCounters &&
          serverinfo.metrics.operatorCounters.match &&
          serverinfo.metrics.operatorCounters.match.$text,
        regex:
          serverinfo.metrics &&
          serverinfo.metrics.operatorCounters &&
          serverinfo.metrics.operatorCounters.match &&
          serverinfo.metrics.operatorCounters.match.$regex,
        ttl: serverinfo.metrics && serverinfo.metrics.ttl,
        aggStageCounters:
          serverinfo.metrics && serverinfo.metrics.aggStageCounters,
        operatorCounters:
          serverinfo.metrics && serverinfo.metrics.operatorCounters,
      };
      returnObj.wiredTiger = {
        perf: serverinfo.wiredTiger && serverinfo.wiredTiger.perf,
        capacity: serverinfo.wiredTiger && serverinfo.wiredTiger.capacity,
        blockCache:
          serverinfo.wiredTiger && serverinfo.wiredTiger["block-cache"],
      };
    } catch (err) {
      _errors.push({
        function: "printServerInfo",
        error: err,
      });
    }
    return returnObj;
  });
}

function processRepSetConf() {
  try {
    var confInfo = rs.conf().members;
    printInfo("members", function () {
      return confInfo.length;
    });
    printInfo("replicaSetConfig", function () {
      confInfo.forEach((member) => {
        if (member.slaveDelay) {
          member.secondaryDelaySecs = member.slaveDelay.toNumber();
          delete member.slaveDelay;
        }
      });
      return confInfo;
    });
    printInfo("configuration", function () {
      return "ReplicaSet";
    });
    return true;
  } catch (err) {
    if (err.codeName === "NoReplicationEnabled") {
      printInfo("configuration", function () {
        return "SingleNode";
      });
      return false;
    } else {
      _errors.push({
        function: "processRepSetConf",
        error: err,
      });
    }
  }
}

function printShardOrReplicaSetInfo() {
  try {
    if (db.serverStatus().process === "mongos") {
      //sharded
      printInfo("configuration", function () {
        return "Sharded";
      });
      printShardInfo();
      return true;
    } else {
      //replicaset or standalone
      printReplicaSetInfo();
      return false;
    }
  } catch (err) {
    _errors.push({
      function: "printShardOrReplicaSetInfo",
      error: err,
    });
  }
}

// Sharding metadata per namespace, populated by printShardInfo() and reused
// by printDataInfo() to enrich collection stats without ever querying the
// user collections themselves.
var _shardMetaByNs = {};

function printShardInfo() {
  section = "shard_info";
  var configDB = db.getSiblingDB("config");

  printInfo("shardingVersion", function () {
    try {
      return configDB.getCollection("version").findOne();
    } catch (err) {
      _errors.push({
        function: "shardingVersion",
        error: err,
      });
    }
  });

  printInfo("shardingSettings", function () {
    try {
      return configDB.settings.find().sort({ _id: 1 }).toArray();
    } catch (err) {
      _errors.push({
        function: "shardingSettings",
        error: err,
      });
    }
  });

  printInfo("balancerStatus", function () {
    try {
      return db.adminCommand({ balancerStatus: 1 });
    } catch (err) {
      _errors.push({
        function: "balancerStatus",
        error: err,
      });
      return null;
    }
  });

  printInfo("routers", function () {
    try {
      return configDB.mongos.find().sort({ _id: 1 }).toArray();
    } catch (err) {
      _errors.push({
        function: "routers",
        error: err,
      });
    }
  });

  printInfo("shards", function () {
    try {
      return configDB.shards.find().sort({ _id: 1 }).toArray();
    } catch (err) {
      _errors.push({
        function: "shards",
        error: err,
      });
    }
  });

  // MongoDB >= 5.0 keys config.chunks by the collection uuid; older versions
  // key it by namespace. Detect once and build the right filter per collection.
  var sampleChunk = null;
  try {
    sampleChunk = configDB.chunks.findOne();
  } catch (err) {
    _errors.push({
      function: "chunksSample",
      error: err,
    });
  }
  var chunksKeyedByUUID = !!(
    sampleChunk && typeof sampleChunk.uuid !== "undefined"
  );

  var chunkFilterFor = function (coll) {
    if (chunksKeyedByUUID && typeof coll.uuid !== "undefined")
      return { uuid: coll.uuid };
    return { ns: coll._id };
  };

  printInfo("shardedDatabases", function () {
    try {
      var ret = [];
      configDB.databases
        .find()
        .sort({ _id: 1 })
        .forEach(function (dbDoc) {
          doc = {};
          for (k in dbDoc) {
            if (dbDoc.hasOwnProperty(k)) doc[k] = dbDoc[k];
          }
          doc["collections"] = [];

          // config.databases lost the "partitioned" flag on 6.0+, so sharded
          // collections are discovered by namespace prefix instead.
          var nsPrefix = new RegExp(
            "^" +
              String(dbDoc._id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
              "\\."
          );
          configDB.collections
            .find({ _id: nsPrefix })
            .sort({ _id: 1 })
            .forEach(function (coll) {
              if (coll.dropped === true) return;

              collDoc = {};
              collDoc["_id"] = coll._id;
              collDoc["key"] = coll.key;
              collDoc["unique"] = coll.unique === true;
              collDoc["balancing"] = coll.noBalance === true ? false : true;
              // MongoDB 8.0+ also tracks unsharded collections moved with
              // moveCollection; they carry unsplittable: true
              if (typeof coll.unsplittable !== "undefined")
                collDoc["unsplittable"] = coll.unsplittable;
              if (typeof coll.maxChunkSizeBytes !== "undefined")
                collDoc["maxChunkSizeBytes"] = coll.maxChunkSizeBytes;

              var chunkFilter = chunkFilterFor(coll);

              // Per-shard chunk count plus the min/max shard key bounds owned
              // by each shard, straight from config.chunks metadata
              var distribution = [];
              var totalChunks = 0;
              configDB.chunks
                .aggregate([
                  { $match: chunkFilter },
                  {
                    $group: {
                      _id: "$shard",
                      nChunks: { $sum: 1 },
                      nJumboChunks: {
                        $sum: { $cond: [{ $eq: ["$jumbo", true] }, 1, 0] },
                      },
                      minShardKey: { $min: "$min" },
                      maxShardKey: { $max: "$max" },
                    },
                  },
                  { $sort: { _id: 1 } },
                ])
                .forEach(function (z) {
                  totalChunks += z.nChunks;
                  distribution.push({
                    shard: z._id,
                    nChunks: z.nChunks,
                    nJumboChunks: z.nJumboChunks,
                    minShardKey: z.minShardKey,
                    maxShardKey: z.maxShardKey,
                  });
                });
              collDoc["totalChunks"] = totalChunks;
              collDoc["distribution"] = distribution;

              // Whole-collection key range (usually MinKey -> MaxKey; for
              // hashed keys these are hash values)
              var bounds = configDB.chunks
                .aggregate([
                  { $match: chunkFilter },
                  {
                    $group: {
                      _id: null,
                      min: { $min: "$min" },
                      max: { $max: "$max" },
                    },
                  },
                ])
                .toArray();
              collDoc["keyRange"] =
                bounds.length > 0
                  ? { min: bounds[0].min, max: bounds[0].max }
                  : null;

              if (_printChunkDetails) {
                collDoc["chunks"] = [];
                configDB.chunks
                  .find(chunkFilter)
                  .sort({ min: 1 })
                  .forEach(function (chunk) {
                    chunkDoc = {};
                    chunkDoc["min"] = chunk.min;
                    chunkDoc["max"] = chunk.max;
                    chunkDoc["shard"] = chunk.shard;
                    chunkDoc["jumbo"] = chunk.jumbo ? true : false;
                    collDoc["chunks"].push(chunkDoc);
                  });
              }

              collDoc["tags"] = [];
              configDB.tags
                .find({ ns: coll._id })
                .sort({ min: 1 })
                .forEach(function (tag) {
                  tagDoc = {};
                  tagDoc["tag"] = tag.tag;
                  tagDoc["min"] = tag.min;
                  tagDoc["max"] = tag.max;
                  collDoc["tags"].push(tagDoc);
                });

              _shardMetaByNs[coll._id] = collDoc;
              doc["collections"].push(collDoc);
            });

          // Preserve the pre-6.0 "partitioned" semantics for consumers
          if (typeof doc["partitioned"] === "undefined")
            doc["partitioned"] = doc["collections"].length > 0;

          ret.push(doc);
        });
      return ret;
    } catch (err) {
      _errors.push({
        function: "shardedDatabases",
        error: err,
      });
    }
  });

  // Owned vs orphaned docs/bytes per shard, from cluster metadata only.
  // Requires MongoDB 6.0.3+; on older versions this quietly returns null.
  printInfo("shardedDataDistribution", function () {
    if (!_collectShardedDataDistribution) return null;
    try {
      return db
        .getSiblingDB("admin")
        .aggregate([{ $shardedDataDistribution: {} }])
        .toArray();
    } catch (err) {
      return null;
    }
  });
}

function printReplicaSetInfo() {
  if (processRepSetConf()) {
    printInfo("replicationInfo", function () {
      returnObj = {};
      try {
        returnObj = {
          logSizeMB: db.getReplicationInfo().logSizeMB, // Comes in as MB
          usedMB: db.getReplicationInfo().usedMB, // Comes in as MB
          timeDiffHours: db.getReplicationInfo().timeDiffHours,
        };
      } catch (err) {
        _errors.push({
          function: "printReplicaSetInfo",
          error: err,
        });
        console.log(err);
      }
      return returnObj;
    });
  }
}

function parseCollectionStatsCreationString(creationString) {
  returnObj = [];
  try {
    const creationStringArray = creationString.split(",");
    creationStringArray.forEach((key) => {
      if (key.startsWith("block_compressor")) {
        returnObj.push({
          block_compressor: key.split("=")[1],
        });
      }
    });
  } catch (err) {
    _errors.push({
      function: "parseCollectionStatsCreationString",
      error: err,
    });
  }
  return returnObj;
}

// collStats is a server command (no collection query); on mongos it returns
// merged totals plus a per-shard breakdown under "shards".
function getCollStatsViaCommand(sdb, collName) {
  var res = null;
  try {
    res = sdb.runCommand({ collStats: collName });
  } catch (err) {
    res = null;
  }
  if (res && res.ok) return res;
  return null;
}

// On mongos the merged collStats has no top-level wiredTiger section; take it
// from the first shard that reports one.
function firstShardWiredTiger(colstats) {
  if (!colstats) return null;
  if (colstats.wiredTiger) return colstats.wiredTiger;
  if (colstats.shards) {
    for (var shardName in colstats.shards) {
      if (colstats.shards[shardName] && colstats.shards[shardName].wiredTiger)
        return colstats.shards[shardName].wiredTiger;
    }
  }
  return null;
}

// Sharded timeseries collections are registered under system.buckets.<name>
function lookupShardMeta(dbName, collName) {
  return (
    _shardMetaByNs[dbName + "." + collName] ||
    _shardMetaByNs[dbName + ".system.buckets." + collName] ||
    null
  );
}

// Index info on mongos: definitions come from listIndexes (metadata); usage
// stats come from $indexStats, which reads accumulated per-index counters
// without scanning documents. Enabled by default (_indexStatsOnMongos = true);
// set it to false for strict catalog-only output.
function getMongosIndexInfo(sdb, collName) {
  var info = { definitions: null, stats: null };
  try {
    info.definitions = sdb.getCollection(collName).getIndexes();
  } catch (err) {
    _errors.push({
      function: "getMongosIndexInfo.listIndexes." + collName,
      error: err.message ? err.message : String(err),
    });
  }
  if (_indexStatsOnMongos) {
    try {
      info.stats = sdb.runCommand({
        aggregate: collName,
        pipeline: [{ $indexStats: {} }, { $project: { host: 0, spec: 0 } }],
        cursor: {},
      }).cursor.firstBatch;
    } catch (err) {
      _errors.push({
        function: "getMongosIndexInfo.indexStats." + collName,
        error: err.message ? err.message : String(err),
      });
    }
  }
  return info;
}

// Replaces getShardDistribution(): combines the per-shard breakdown of the
// collStats command with chunk metadata from config.chunks. Also reported for
// unsharded collections so the primary shard placement is visible.
function buildShardDistribution(colstats, shardMeta) {
  if (!colstats || !colstats.shards) return null;
  var totalSize = colstats.size || 0;
  var totalCount = colstats.count || 0;
  var perShard = [];
  Object.keys(colstats.shards)
    .sort()
    .forEach(function (shardName) {
      var s = colstats.shards[shardName];
      var chunkInfo = null;
      if (shardMeta && shardMeta.distribution) {
        shardMeta.distribution.forEach(function (d) {
          if (d.shard === shardName) chunkInfo = d;
        });
      }
      perShard.push({
        shard: shardName,
        dataSize: s.size,
        storageSize: s.storageSize,
        count: s.count,
        avgObjSize: s.avgObjSize,
        totalIndexSize: s.totalIndexSize,
        nChunks: chunkInfo ? chunkInfo.nChunks : null,
        nJumboChunks: chunkInfo ? chunkInfo.nJumboChunks : null,
        minShardKey: chunkInfo ? chunkInfo.minShardKey : null,
        maxShardKey: chunkInfo ? chunkInfo.maxShardKey : null,
        estimatedDataPercent:
          totalSize > 0 ? Math.round((s.size / totalSize) * 10000) / 100 : null,
        estimatedDocPercent:
          totalCount > 0
            ? Math.round((s.count / totalCount) * 10000) / 100
            : null,
      });
    });
  return {
    sharded: colstats.sharded === true,
    shardKey: shardMeta ? shardMeta.key : null,
    unique: shardMeta ? shardMeta.unique : null,
    balancing: shardMeta ? shardMeta.balancing : null,
    totalChunks: shardMeta ? shardMeta.totalChunks : null,
    keyRange: shardMeta ? shardMeta.keyRange : null,
    tags: shardMeta ? shardMeta.tags : null,
    shards: perShard,
  };
}

// Sharded (mongos) version of the regular-collection stats block. Uses only
// metadata sources so user collections are never queried.
function collectMongosCollectionStats(dbName, collName, collectionstats) {
  var sdb = db.getSiblingDB(dbName);
  var colstats = getCollStatsViaCommand(sdb, collName);
  if (!colstats) {
    _errors.push({
      function: "collectMongosCollectionStats",
      error: "collStats failed for " + dbName + "." + collName,
    });
    return;
  }
  var indexInfo = getMongosIndexInfo(sdb, collName);
  var wt = firstShardWiredTiger(colstats);

  collectionstats.push({
    name: collName,
    type: "regular",
    dataSize: colstats.size,
    storageSize: colstats.storageSize,
    count: colstats.count,
    avgObjSize: colstats.avgObjSize,
    freeStorageSize: colstats.freeStorageSize,
    capped: colstats.capped,
    nindexes: colstats.nindexes,
    indexBuilds: colstats.indexBuilds,
    totalIndexSize: colstats.totalIndexSize,
    totalSize: colstats.totalSize,
    creationString: wt && wt.creationString,
    parsedCreationString: parseCollectionStatsCreationString(
      wt && wt.creationString
    ),
    shardDistribution: buildShardDistribution(
      colstats,
      lookupShardMeta(dbName, collName)
    ),
    indexes: {
      indexSizes: colstats.indexSizes,
      definitions: indexInfo.definitions,
      stats: indexInfo.stats,
    },
  });
}

// Sharded (mongos) version of the timeseries stats block. collStats answers
// for the view on recent versions; otherwise read system.buckets directly.
function collectMongosTimeseriesStats(dbName, collName, collectionstats) {
  var sdb = db.getSiblingDB(dbName);
  var storageStats =
    getCollStatsViaCommand(sdb, collName) ||
    getCollStatsViaCommand(sdb, "system.buckets." + collName);
  if (!storageStats) {
    _errors.push({
      function: "collectMongosTimeseriesStats",
      error: "collection stats failed for " + dbName + "." + collName,
    });
    return;
  }
  var indexInfo = getMongosIndexInfo(sdb, collName);
  var wt = firstShardWiredTiger(storageStats);

  collectionstats.push({
    name: collName,
    type: "timeseries",
    dataSize: storageStats.size,
    storageSize: storageStats.storageSize,
    // When stats come from system.buckets there is no timeseries
    // subdocument: each bucket is one document.
    bucketCount: storageStats.timeseries
      ? storageStats.timeseries.bucketCount
      : storageStats.count,
    avgBucketSize: storageStats.timeseries
      ? storageStats.timeseries.avgBucketSize
      : storageStats.avgObjSize,
    freeStorageSize: storageStats.freeStorageSize,
    capped: storageStats.capped,
    nindexes: storageStats.nindexes,
    indexBuilds: storageStats.indexBuilds,
    totalIndexSize: storageStats.totalIndexSize,
    totalSize: storageStats.totalSize,
    creationString: wt && wt.creationString,
    parsedCreationString: parseCollectionStatsCreationString(
      wt && wt.creationString
    ),
    shardDistribution: buildShardDistribution(
      storageStats,
      lookupShardMeta(dbName, collName)
    ),
    indexes: {
      indexSizes: storageStats.indexSizes,
      definitions: indexInfo.definitions,
      stats: indexInfo.stats,
    },
  });
}

function printDataInfo(isMongoS) {
  section = "data_info";
  var totalIndexSize = 0,
    totalStorageSize = 0,
    totalDataSize = 0,
    nIndexes = 0;
  var dbs = db.getMongo().getDBs();
  dbs.databases.sort((a, b) => b.sizeOnDisk - a.sizeOnDisk);
  var collections_counter = 0;
  try {
    if (dbs.databases) {
      var dbstats = [];
      dbs.databases.forEach(function (mydb) {
        if (!/^(admin|local|config)$/.test(mydb.name)) {
          var stats = db.getSiblingDB(mydb.name).stats();
          var collectionstats = [];
          db.getSiblingDB(mydb.name)
            .getCollectionInfos({ type: "collection" })
            .forEach(function (collectionInfo) {
              if (!/system/.test(collectionInfo.name)) {
                //check max collections;
                if (collections_counter < _maxCollections) {
                  if (isMongoS) {
                    // Sharded: metadata-only path (collStats command,
                    // listIndexes, config.*) - no user-collection queries
                    collectMongosCollectionStats(
                      mydb.name,
                      collectionInfo["name"],
                      collectionstats
                    );
                  } else {
                    // ReplicaSet/SingleNode: v0.11 path, unchanged
                    var colstats = db
                      .getSiblingDB(mydb.name)
                      .getCollection(collectionInfo["name"])
                      .stats();
                    var indexstatss = db.getSiblingDB(mydb.name).runCommand({
                      aggregate: collectionInfo["name"],
                      pipeline: [
                        { $indexStats: {} },
                        { $project: { host: 0, spec: 0 } },
                      ],
                      cursor: {},
                    }).cursor.firstBatch;

                    var shardDistribution = null;
                    collectionstats.push({
                      name: collectionInfo["name"],
                      type: "regular",
                      dataSize: colstats.size,
                      storageSize: colstats.storageSize,
                      count: colstats.count,
                      avgObjSize: colstats.avgObjSize,
                      freeStorageSize: colstats.freeStorageSize,
                      capped: colstats.capped,
                      nindexes: colstats.nindexes,
                      indexBuilds: colstats.indexBuilds,
                      totalIndexSize: colstats.totalIndexSize,
                      totalSize: colstats.totalSize,
                      creationString:
                        colstats.wiredTiger &&
                        colstats.wiredTiger.creationString,
                      parsedCreationString: parseCollectionStatsCreationString(
                        colstats.wiredTiger &&
                          colstats.wiredTiger.creationString
                      ),
                      shardDistribution: shardDistribution,
                      indexes: {
                        indexSizes: colstats.indexSizes,
                        stats: indexstatss,
                      },
                    });
                  }
                }
                collections_counter++;
              }
            });

          // time series collection
          db.getSiblingDB(mydb.name)
            .getCollectionInfos({ type: "timeseries" })
            .forEach(function (collectionInfo) {
              //check max collections;
              if (collections_counter < _maxCollections) {
                if (isMongoS) {
                  collectMongosTimeseriesStats(
                    mydb.name,
                    collectionInfo["name"],
                    collectionstats
                  );
                } else {
                  // ReplicaSet/SingleNode: v0.11 path, unchanged
                  var colstats = db.getSiblingDB(mydb.name).runCommand({
                    aggregate: collectionInfo["name"],
                    pipeline: [{ $collStats: { storageStats: {}, count: {} } }],
                    cursor: {},
                  }).cursor.firstBatch[0];

                  var indexstatss = db.getSiblingDB(mydb.name).runCommand({
                    aggregate: collectionInfo["name"],
                    pipeline: [
                      { $indexStats: {} },
                      { $project: { host: 0, spec: 0 } },
                    ],
                    cursor: {},
                  }).cursor.firstBatch;

                  var shardDistribution = null;

                  var { storageStats } = colstats;

                  collectionstats.push({
                    name: collectionInfo["name"],
                    type: "timeseries",
                    dataSize: storageStats.size,
                    storageSize: storageStats.storageSize,
                    bucketCount: storageStats.timeseries.bucketCount,
                    avgBucketSize: storageStats.timeseries.avgBucketSize,
                    freeStorageSize: storageStats.freeStorageSize,
                    capped: storageStats.capped,
                    nindexes: storageStats.nindexes,
                    indexBuilds: storageStats.indexBuilds,
                    totalIndexSize: storageStats.totalIndexSize,
                    totalSize: storageStats.totalSize,
                    creationString:
                      storageStats.wiredTiger &&
                      storageStats.wiredTiger.creationString,
                    parsedCreationString: parseCollectionStatsCreationString(
                      storageStats.wiredTiger &&
                        storageStats.wiredTiger.creationString
                    ),
                    shardDistribution: shardDistribution,
                    indexes: {
                      indexSizes: storageStats.indexSizes,
                      stats: indexstatss,
                    },
                  });
                }
              }
              collections_counter++;
            });

          dbstats.push({
            db: stats.db,
            collections: stats.collections,
            views: stats.views,
            dataSize: stats.dataSize,
            storageSize: stats.storageSize,
            indexSize: stats.indexSize,
            totalSize: stats.totalSize,
            avgObjSize: stats.avgObjSize,
            indexes: stats.indexes,
            collectionstats: collectionstats,
          });
          totalIndexSize += Number(stats.indexSize);
          totalStorageSize += Number(stats.storageSize);
          totalDataSize += Number(stats.dataSize);
          nIndexes += Number(stats.indexes);
        }
      });
      printInfo("databaseStats", function () {
        return dbstats;
      });
      printInfo("nDatabases", function () {
        if (isMongoS) {
          // mongos has no "local" database, so the v0.11 formula undercounts
          return dbs.databases.filter(function (d) {
            return !/^(admin|local|config)$/.test(d.name);
          }).length;
        }
        return db.getMongo().getDBNames().length - 3;
      });
      printInfo("totalDataSize", function () {
        return totalDataSize;
      });
      printInfo("totalStorageSize", function () {
        return totalStorageSize;
      });
      printInfo("totalIndexSize", function () {
        return totalIndexSize;
      });
      printInfo("nCollections", function () {
        return collections_counter;
      });
      printInfo("nIndexes", function () {
        return nIndexes;
      });
    }
    if (collections_counter > _maxCollections) {
      throw {
        message:
          "MaxCollectionsExceededException: There are " +
          collections_counter +
          " collections " +
          "which is above the max allowed of " +
          _maxCollections +
          " for this script. No more database and " +
          "collection-level stats will be gathered, so the overall data is " +
          "incomplete. ",
      };
    }
  } catch (e) {
    _errors.push({
      function: "printDataInfo",
      error: e.message,
    });
  }
}

function additionalInfo() {
  printInfo("serverCmdLineOpts", function () {
    try {
      serverCmdLineOpts = db.serverCmdLineOpts();
      return {
        arguments: serverCmdLineOpts.argv,
        parsed: serverCmdLineOpts.parsed,
      };
    } catch (err) {
      _errors.push({
        function: "additionalInfoServerCmdLineOpts",
        error: err,
      });
    }
  });

  printInfo("clusterAuthMode", function () {
    try {
      return db.adminCommand({
        getParameter: 1,
        clusterAuthMode: 1,
      }).clusterAuthMode;
    } catch (err) {
      _errors.push({
        function: "additionalInfoClusterAuthMode",
        error: err,
      });
    }
  });

  printInfo("shellVersion", function () {
    try {
      return version();
    } catch (err) {
      _errors.push({
        function: "additionalInfoVersion",
        error: err,
      });
    }
  });

  printInfo("tlsMode", function () {
    try {
      return db.adminCommand({ getParameter: "*" }).tlsMode;
    } catch (err) {
      _errors.push({
        function: "additionalInfoTlsMode",
        error: err,
      });
    }
  });

  printInfo(
    "scriptInfo",
    function () {
      return { v: _version, ts: new Date() };
    },
    section
  );

  printInfo("errors", function () {
    return _errors;
  });
}

if (typeof _printJSON === "undefined") var _printJSON = true;
if (typeof _printChunkDetails === "undefined") var _printChunkDetails = false;
if (typeof _ref === "undefined") var _ref = null;

// $indexStats reports per-index usage (accesses.ops) from in-memory counters
// the mongod already keeps; it does not scan documents, so it is cheap. On by
// default to match the replica set path. Set to false before running for a
// strict catalog-only output (no aggregate touched at all).
if (typeof _indexStatsOnMongos === "undefined") var _indexStatsOnMongos = true;

// $shardedDataDistribution (MongoDB 6.0.3+) reports owned/orphaned docs and
// bytes per shard from cluster metadata. Set to false to skip it.
if (typeof _collectShardedDataDistribution === "undefined")
  var _collectShardedDataDistribution = true;

// Limit the number of collections this script gathers stats on in order
// to avoid the possibility of running out of file descriptors. This has
// been set to an extremely conservative number but can be overridden
// by setting _maxCollections to a higher number prior to running this
// script.
if (typeof _maxCollections === "undefined") var _maxCollections = 2500;

var _total_collection_ct = 0;
var _output = {};
var _errors = [];
var _tag = ObjectId();
if (!_printJSON) {
  print("================================");
  print("MongoDB Config and Schema Report");
  print("getMongoData.js version " + _version);
  print("================================");
}

try {
  printServerInfo();
  var isMongoS = printShardOrReplicaSetInfo();
  printDataInfo(isMongoS);
  additionalInfo();
} catch (e) {
  // To ensure that the operator knows there was an error, print the error
  // even when outputting JSON to make it invalid JSON.
  print("\nERROR: " + e.message);
}

// Print JSON output
// use value < 0 for no spaces
if (_printJSON) print(JSON.stringify(_output, jsonStringifyReplacer, 0));
