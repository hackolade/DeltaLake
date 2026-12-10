'use strict';

const async = require('async');
let connectionData = null;

const fetchRequestHelper = require('./helpers/fetchRequestHelper');
const tableDDlHelper = require('./helpers/tableDDLHelper');
const viewDDLHelper = require('./helpers/viewDDLHelper');
const databricksHelper = require('./helpers/databricksHelper');
const {
	getErrorMessage,
	cleanEntityName,
	isViewDdl,
	isTableDdl,
	getTemplateDocByJsonSchema,
} = require('./helpers/utils');
const { getCleanedUrl } = require('../forward_engineering/utils/general');
const { isSupportUnityCatalog } = require('./helpers/databricksHelper');
const unityTagsHelper = require('./helpers/unityTagsHelper');
const { adaptJsonSchema } = require('./adaptJsonSchema');
const { getVariantColumnsWithResolvedSubtype } = require('./helpers/variantPropertiesSubtypeResolveHelper');
const { getPropertiesPotentiallyContainingJSON } = require('./helpers/columnsREHelper');
const { parseViewStatement } = require('./parseViewStatement');
const { clearAccessToken, resolveAccessToken } = require('./helpers/oauthHelper');

const DEFAULT_DATABRICKS_CATALOG_NAME = 'hive_metastore';

module.exports = {
	disconnect: function (connectionInfo, logger, cb) {
		clearAccessToken();
		fetchRequestHelper.destroyActiveContext();
		cb();
	},

	testConnection: async (connectionInfo, logger, cb, app) => {
		try {
			connectionData = {
				host: getCleanedUrl(connectionInfo.host),
				clusterId: connectionInfo.clusterId,
				accessToken: await resolveAccessToken({ connectionInfo, app }),
				catalogName: connectionInfo.catalogName,
				databaseName: connectionInfo.databaseName,
				queryRequestTimeout: connectionInfo.queryRequestTimeout,
				sparkConfig: getSparkConfigurations(connectionInfo),
				logger,
			};

			logInfo('Test connection RE', connectionInfo, logger);

			const clusterState = await databricksHelper.getClusterStateInfo(connectionData, logger);
			logger.log('info', { clusterState }, 'Cluster state info');

			await databricksHelper.getFirstDatabaseCollectionName(connectionData, clusterState.spark_version, logger);

			if (!clusterState.isRunning) {
				cb({ message: `Cluster is unavailable. Cluster status: ${clusterState.state}`, type: 'simpleError' });
			}
			cb();
		} catch (err) {
			logger.log('error', { message: err.message, stack: err.stack, error: err }, 'Test connection RE');
			cb({ message: getErrorMessage(err), stack: err.stack });
		}
	},

	async getDatabases(connectionInfo, logger, cb, app) {
		logInfo('Retrieving databases information', connectionInfo, logger);

		try {
			connectionData = {
				host: getCleanedUrl(connectionInfo.host),
				clusterId: connectionInfo.clusterId,
				accessToken: await resolveAccessToken({ connectionInfo, app }),
				queryRequestTimeout: connectionInfo.queryRequestTimeout,
				sparkConfig: getSparkConfigurations(connectionInfo),
				logger,
			};
			const clusterState = await databricksHelper.getClusterStateInfo(connectionData, logger);
			logger.log('info', { clusterState }, 'Cluster state info');

			let catalogNames = [];

			if (!isSupportUnityCatalog(clusterState.spark_version)) {
				// In that case 'default' it's not a real container,
				// is used only for bypass error when cluster doesn't contain any of catalogs
				catalogNames = ['default'];
				logger.log(
					'info',
					catalogNames,
					"Databricks runtime doesn't support Unity catalog. Use 'default' container for schemas.",
				);
			} else if (connectionInfo.catalogName) {
				catalogNames = [connectionInfo.catalogName];
			} else {
				catalogNames = await fetchRequestHelper.fetchClusterCatalogNames({
					connectionInfo: connectionData,
					logger,
				});
			}

			logger.log('info', catalogNames, 'Catalog names list');

			cb(null, catalogNames);
		} catch (err) {
			logger.log('error', { message: err.message, stack: err.stack, error: err }, 'Retrieving catalogs names');
			cb({ message: getErrorMessage(err), stack: err.stack });
		}
	},

	getDocumentKinds(connectionInfo, logger, callback) {
		callback(null, []);
	},

	getDbCollectionsNames: async (connectionInfo, logger, cb, app) => {
		logger.log('info', connectionInfo, 'Retrieving tables and views information', connectionInfo.hiddenKeys);

		try {
			connectionData = {
				host: getCleanedUrl(connectionInfo.host),
				clusterId: connectionInfo.clusterId,
				accessToken: await resolveAccessToken({ connectionInfo, app }),
				catalogName: connectionInfo.database,
				databaseName: connectionInfo.databaseName,
				queryRequestTimeout: connectionInfo.queryRequestTimeout,
				sparkConfig: getSparkConfigurations(connectionInfo),
				logger,
			};

			const clusterState = await databricksHelper.getClusterStateInfo(connectionData, logger);

			const dbCollectionsNames = await databricksHelper.getDatabaseCollectionNames(
				connectionData,
				clusterState.spark_version,
				logger,
				{ includeSystemCollection: connectionInfo.includeSystemCollection },
			);

			cb(null, dbCollectionsNames);
		} catch (err) {
			try {
				const clusterState = await databricksHelper.getClusterStateInfo(connectionData, logger);
				if (!clusterState.isRunning) {
					logger.log(
						'error',
						{ message: err.message, stack: err.stack, error: err },
						`Cluster is unavailable. Cluster state: ${clusterState.state}`,
					);
					cb({
						message: `Cluster is unavailable. Cluster state: ${clusterState.state}`,
						type: 'simpleError',
					});
					return;
				}
			} catch (err) {
				logger.log('error', { message: err.message, stack: err.stack, error: err }, `Cluster is unavailable.`);
				cb({ message: getErrorMessage(err), stack: err.stack });
				return;
			}

			logger.log(
				'error',
				{ message: err.message, stack: err.stack, error: err },
				'Retrieving databases and tables names',
			);
			cb({ message: getErrorMessage(err), stack: err.stack });
		}
	},

	getDbCollectionsData: async (data, logger, cb, app) => {
		logger.log('info', data, 'Retrieving schema', data.hiddenKeys);

		const progress = message => {
			logger.log('info', message, 'Retrieving schema', data.hiddenKeys);
			logger.progress(message);
		};

		let clusterState;

		try {
			clusterState = await databricksHelper.getClusterStateInfo(connectionData, logger);

			const collections = data.collectionData.collections;
			const dataBaseNames = data.collectionData.dataBaseNames;
			const fieldInference = data.fieldInference;
			const isUnityCatalogSupports = isSupportUnityCatalog(clusterState.spark_version);
			const isUnityCatalogEnabled =
				isUnityCatalogSupports && databricksHelper.isEnabledUnityCatalog(clusterState.data_security_mode);

			if (!isUnityCatalogEnabled) {
				logger.log('info', '', 'Unity Catalog is disabled');
			}
			const unityTags = isUnityCatalogEnabled
				? await unityTagsHelper.getNormalizedUnityTags(connectionData, logger, {
						catalogName: data.database || connectionData.catalogName,
						schemaNames: dataBaseNames,
					})
				: {
						catalogTags: [],
						schemaTags: [],
						tableTags: [],
						columnTags: [],
					};

			progress({
				message: 'Start getting data from entities',
				containerName: 'databases',
				entityName: 'entities',
			});
			const isManagedLocationSupports =
				isUnityCatalogSupports && data.database !== DEFAULT_DATABRICKS_CATALOG_NAME;
			const clusterData = await databricksHelper.getClusterData(
				connectionData,
				dataBaseNames,
				collections,
				isManagedLocationSupports,
				logger,
			);

			progress({ message: 'Start getting entities ddl', containerName: 'databases', entityName: 'entities' });
			const entitiesDdl = await databricksHelper.getEntitiesDDL(
				connectionData,
				dataBaseNames,
				collections,
				clusterState.spark_version,
				logger,
				clusterData,
			);
			const ddlByEntity = entitiesDdl.reduce((ddlByEntity, ddlObject) => {
				const entityName = Object.keys(ddlObject)[0];
				return { ...ddlByEntity, [entityName]: ddlObject[entityName] };
			}, {});

			progress({
				message: 'Entities ddl retrieved successfully',
				containerName: 'databases',
				entityName: 'entities',
			});

			let warnings = dataBaseNames.flatMap(dbName =>
				clusterData[dbName].dbTables
					.filter(table => table.metadataError)
					.map(table => ({ code: 'TABLE_METADATA_ERROR', dbName, entityName: table.name })),
			);
			let relationships = [];

			const entitiesPromises = await dataBaseNames.reduce(async (packagesPromise, dbName) => {
				const dbData = clusterData[dbName];
				const packages = await packagesPromise;
				const tablesPackages = await async.mapLimit(
					dbData.dbTables.filter(table => isTableDdl(ddlByEntity[`${dbName}.${table.name}`])),
					40,
					async table => {
						const ddl = ddlByEntity[`${dbName}.${table.name}`];

						progress({
							message: 'Start processing data from table',
							containerName: dbName,
							entityName: table.name,
						});
						const { tableTags, columnTags } = unityTags;
						const dbInfoForTags = {
							schemaName: dbName,
							tableName: table.name,
							catalogName: dbData.dbProperties.catalogName,
						};
						const filteredUnityTagsByTable = unityTagsHelper.filterUnityTagsByTable(dbInfoForTags, {
							tableTags,
							columnTags,
						});
						let tableData = await tableDDlHelper.getTableData(
							{ ...table, ddl },
							{ ...data, unityTags: filteredUnityTagsByTable },
							logger,
						);

						const columnsPotentiallyContainingJSON = getPropertiesPotentiallyContainingJSON(
							tableData.properties,
						);
						const hasPotentiallyContainingJSONColumns = columnsPotentiallyContainingJSON.length > 0;
						let documents = [];
						if (hasPotentiallyContainingJSONColumns) {
							progress({
								message: 'Start getting documents from table',
								containerName: 'databases',
								entityName: table.name,
							});
							documents = await fetchRequestHelper.fetchDocuments({
								connectionInfo: connectionData,
								dbName,
								tableName: table.name,
								fields: columnsPotentiallyContainingJSON,
								recordSamplingSettings: data.recordSamplingSettings,
								logger,
							});
							tableData.schema = getVariantColumnsWithResolvedSubtype({
								propertiesSchema: tableData.schema,
								documents,
								logger,
							});
							progress({
								message: 'Documents retrieved successfully',
								containerName: 'databases',
								entityName: table.name,
							});
						}

						relationships = relationships.concat(
							(tableData.fkConstraints || []).map(constr => ({ ...constr, childCollection: table.name })),
						);

						progress({
							message: 'Table data processed successfully',
							containerName: dbName,
							entityName: table.name,
						});
						const doc = {
							dbName,
							collectionName: table.name,
							entityLevel: tableData.propertiesPane,
							documents,
							views: [],
							emptyBucket: false,
							validation: {
								jsonSchema: { properties: tableData.schema, required: tableData.requiredColumns },
							},
							bucketInfo: unityTagsHelper.applyUnityTagsToSchema(dbName, dbData.dbProperties, unityTags),
						};

						if (fieldInference.active === 'field') {
							doc.documentTemplate = getTemplateDocByJsonSchema({ properties: tableData.schema });
						}

						return doc;
					},
				);

				const viewsNames = dataBaseNames.reduce((viewsNames, dbName) => {
					const views = (collections[dbName] || [])
						.map(entityName => cleanEntityName(clusterState.spark_version, entityName))
						.filter(entityName => isViewDdl(ddlByEntity[`${dbName}.${entityName}`]));

					return { ...viewsNames, [dbName]: views };
				}, {});

				const hasTables = tablesPackages?.length !== 0;
				const hasViews = viewsNames[dbName]?.length !== 0;
				const isEmptyBucket = !hasTables && !hasViews;
				if (isEmptyBucket) {
					const emptyBucket = {
						dbName: dbName,
						entityLevel: {},
						emptyBucket: isEmptyBucket,
						bucketInfo: dbData.dbProperties,
					};
					return [...packages, emptyBucket];
				} else if (!hasViews) {
					return [...packages, ...tablesPackages];
				}

				const views = await async.mapLimit(viewsNames[dbName], 40, async name => {
					progress({ message: 'Start processing data from view', containerName: dbName, entityName: name });
					const ddl = ddlByEntity[`${dbName}.${name}`];
					const viewTags = unityTagsHelper.filterUnityTagsByView(
						{
							schemaName: dbName,
							viewName: name,
							catalogName: dbData.dbProperties.catalogName,
						},
						unityTags,
					);
					let viewData = {};
					let jsonSchema;
					let documentTemplate;

					try {
						let viewSchema = [];
						let viewSample = [];

						try {
							viewSchema = await fetchRequestHelper.fetchViewSchema({
								connectionInfo: connectionData,
								dbName,
								entityName: name,
								catalogName: dbData.dbProperties.catalogName,
								logger,
							});
							viewSample = await fetchRequestHelper.fetchSample({
								connectionInfo: connectionData,
								dbName,
								entityName: name,
								logger,
							});
						} catch (e) {
							if (e.type === 'warning') {
								warnings.push(e);
							} else {
								throw e;
							}
						}

						viewData = {
							...viewDDLHelper.getViewDataFromDDl(ddl),
							...unityTagsHelper.getUnityTagsForView(viewTags),
						};

						jsonSchema = viewDDLHelper.getJsonSchema(viewSchema, viewSample);

						if (fieldInference.active === 'field') {
							documentTemplate = getTemplateDocByJsonSchema(jsonSchema);
						}

						if (!viewData.selectStatement?.trim()) {
							logger.log(
								'info',
								`[info] Could not parse select statement from the "${name}" view DDL:\n${ddl}\n`,
								'Get view data from DDL',
								data.hiddenKeys,
							);
						}

						if (!viewData.columnList?.length) {
							logger.log(
								'info',
								`[info] Could not parse columns from the "${name}" view DDL:\n${ddl}\n`,
								'Get view data from DDL',
								data.hiddenKeys,
							);
						}
					} catch (error) {
						logger.log('info', error, `Error parsing ddl statement: \n${ddl}\n`, data.hiddenKeys);
						return createViewPackage({ name });
					}

					progress({ message: 'View data processed successfully', containerName: dbName, entityName: name });

					return createViewPackage({
						name,
						viewData,
						jsonSchema,
						documentTemplate,
					});
				});

				const viewPackage = Promise.resolve({
					dbName: dbName,
					entityLevel: {},
					views,
					emptyBucket: false,
					bucketInfo: dbData.dbProperties,
				});

				return [...packages, ...tablesPackages, viewPackage];
			}, Promise.resolve([]));
			const packages = await Promise.all(entitiesPromises);
			fetchRequestHelper.destroyActiveContext();

			if (warnings.length) {
				clusterState = {
					...clusterState,
					warning: createWarning(warnings),
				};
			}

			cb(null, packages, clusterState, relationships);
		} catch (err) {
			clusterState ??= await databricksHelper.getClusterStateInfo(connectionData, logger);

			if (!clusterState.isRunning) {
				logger.log(
					'error',
					{ message: err.message, stack: err.stack, error: err },
					`Cluster is unavailable. Cluster state: ${clusterState.state}`,
				);
				cb({ message: `Cluster is unavailable. Cluster state: ${clusterState.state}`, type: 'simpleError' });
				return;
			}
			handleError(logger, err, cb);
		}
	},

	adaptJsonSchema,

	parseViewStatement,
};

const logInfo = (step, connectionInfo, logger) => {
	logger.clear();
	logger.log('info', connectionInfo, 'connectionInfo', connectionInfo.hiddenKeys);
};

const handleError = (logger, error, cb) => {
	const message = getErrorMessage(error);
	logger.log('error', { error }, 'Reverse Engineering error');
	cb(message);
};

const createViewPackage = ({ name, viewData = {}, jsonSchema, documentTemplate }) => {
	const selectStatement = viewData.selectStatement || '';
	const viewName = viewData.code || name;

	return {
		name,
		documentTemplate,
		jsonSchema,
		data: {
			...viewData,
			selectStatement,
		},
		ddl: {
			script: `CREATE VIEW ${viewName} AS ${selectStatement};`.replace(/`/g, '"'),
			type: 'postgres',
		},
		mergeSchemas: true,
	};
};

const WARNING_MESSAGES = {
	TABLE_METADATA_ERROR: tableNames =>
		`The column metadata (nullability and indexes) of the following table(s) cannot be retrieved:\n${tableNames}\n These tables are reverse-engineered without it.`,
	VIEW_SCHEMA_ERROR: viewNames =>
		`The schema of the following view(s) cannot be retrieved:\n${viewNames}\n because there's an inconsistency with their underlying tables.\n You must refresh the view(s) in the schema, then try this process again.`,
};

const createWarning = warnings => {
	const message = Object.entries(WARNING_MESSAGES)
		.map(([code, getMessage]) => {
			const codeWarnings = warnings.filter(warning => warning.code === code);
			const entityNames =
				codeWarnings
					.slice(0, 3)
					.map(warning => `\`${warning.dbName}\`.\`${warning.entityName}\``)
					.join('\n') + (codeWarnings.length > 3 ? '\n...' : '');

			return codeWarnings.length ? getMessage(entityNames) : '';
		})
		.filter(Boolean)
		.join('\n---\n');

	return {
		title: 'Reverse-Engineering',
		message: `${message}\n See the log file for more details.`,
		openLog: true,
		size: 'middle',
	};
};

const getSparkConfigurations = connectionInfo => {
	const { azureStorageAccountName, azureStorageAccountKey } = connectionInfo;
	const config = {};

	if (connectionInfo.provider === 'Azure Databricks') {
		if (azureStorageAccountName && azureStorageAccountKey) {
			config[`fs.azure.account.key.${azureStorageAccountName}.dfs.core.windows.net`] = azureStorageAccountKey;
		}
	}

	return config;
};
