const antlr4 = require('antlr4');
const _ = require('lodash');
const SqlBaseLexer = require('../parser/SQLBase/SqlBaseLexer');
const SqlBaseParser = require('../parser/SQLBase/SqlBaseParser');
const SqlBaseToCollectionVisitor = require('../sqlBaseToCollectionsVisitor');
const ExprErrorListener = require('../antlrErrorListener');
const columnREHelper = require('./columnsREHelper');
const { applyUnityTagsToTable, applyUnityTagsToTableProperties } = require('./unityTagsHelper');

const getTableData = async (table, data, logger) => {
	const { ddl, nullableMap, indexes, metadataError } = table;
	let tableData = {};
	try {
		tableData = getTableDataFromDDl(ddl);
		tableData = applyUnityTagsToTable(data.unityTags?.tableTags, tableData);
	} catch (e) {
		logger.log(
			'info',
			`\n${e.message}\n\n${ddl}`,
			'Error parsing ddl statement below. Falling back on alternate method.',
		);
		return {};
	}
	const BloomIndxs = convertIndexes(indexes);
	const tablePropertiesWithNotNullConstraints = tableData.properties.map(property => ({
		...property,
		required: !metadataError && ![true, 'true'].includes(nullableMap[property.name]),
	}));
	const tablePropertiesWithUnityTags = applyUnityTagsToTableProperties(
		data.unityTags?.columnTags,
		tablePropertiesWithNotNullConstraints,
	);
	const tableSchema = tablePropertiesWithUnityTags.reduce(
		(schema, property) => ({ ...schema, [property.name]: property }),
		{},
	);
	const requiredColumns = tablePropertiesWithUnityTags.filter(column => column.required).map(column => column.name);
	tableData = {
		...tableData,
		properties: tablePropertiesWithUnityTags,
		schema: tableSchema,
		requiredColumns,
	};
	if (!_.isEmpty(BloomIndxs)) {
		return Object.assign(tableData, { 'propertiesPane': { ...tableData.propertiesPane, BloomIndxs } });
	}
	return tableData;
};

const getTableDataFromDDl = statement => {
	const chars = new antlr4.InputStream(statement);
	const lexer = new SqlBaseLexer.SqlBaseLexer(chars);
	lexer.removeErrorListeners();
	lexer.addErrorListener(new ExprErrorListener());
	const tokens = new antlr4.CommonTokenStream(lexer);
	const parser = new SqlBaseParser.SqlBaseParser(tokens);
	parser.removeErrorListeners();
	parser.addErrorListener(new ExprErrorListener());
	const tree = parser.singleStatement();
	const sqlBaseToCollectionVisitor = new SqlBaseToCollectionVisitor(statement);
	let parsedTableData = tree.accept(sqlBaseToCollectionVisitor);
	if (!_.isEmpty(parsedTableData.query)) {
		parsedTableData.query = statement.substring(
			parsedTableData.query.select.start,
			parsedTableData.query.select.stop,
		);
	}

	const properties = parsedTableData.colList.map(column => columnREHelper.reverseTableColumn(column));
	return {
		properties,
		fkConstraints: parsedTableData.fkConstraints,
		propertiesPane: {
			code: parsedTableData.table,
			temporaryTable: parsedTableData.isTemporary,
			externalTable: parsedTableData.isExternal,
			streamingTable: parsedTableData.isStreaming,
			orRefresh: parsedTableData.orRefresh,
			tableIfNotExists: parsedTableData.tableIfNotExists,
			using: getTableProvider(parsedTableData.using),
			storedAsTable: getTableProvider(parsedTableData.tableProvider),
			rowFormat: parsedTableData.rowFormat,
			fieldsTerminatedBy: parsedTableData.fieldsTerminatedBy,
			fieldsescapedBy: parsedTableData.escapedBy,
			collectionItemsTerminatedBy: parsedTableData.collectionItemsTerminatedBy,
			mapKeysTerminatedBy: parsedTableData.keysTerminatedBy,
			linesTerminatedBy: parsedTableData.linesSeparatedBy,
			nullDefinedAs: parsedTableData.nullDefinedAs,
			serDeLibrary: parsedTableData.serDeLibrary,
			serDeProperties: parsedTableData.serDeProperties,
			inputFormatClassname: parsedTableData.createFileFormat?.inputFormatClassname,
			outputFormatClassname: parsedTableData.createFileFormat?.outputFormatClassname,
			compositePartitionKey: parsedTableData.partitionBy?.map(key => ({ name: key })),
			compositeClusteringKey: parsedTableData.clusteredBy?.map(key => ({ name: key })),
			sortedByKey: parsedTableData.sortedBy,
			numBuckets: parsedTableData.bucketsNum,
			skewedby: parsedTableData.skewedBy?.map(key => ({ name: key })),
			skewedOn: parsedTableData.skewedOn,
			location: parsedTableData.location,
			tableProperties: parsedTableData.tableProperties,
			description: parsedTableData.commentSpec,
			tableOptions: parsedTableData.tableOptions,
			primaryKey: parsedTableData.primaryKey,
			chkConstr: parsedTableData.chkConstr,
			dltExpectations: parsedTableData.dltExpectations,
			scheduleGroup: parsedTableData.scheduleGroup,
			rowFilterGroup: parsedTableData.rowFilterGroup,
			streamingSourceSelect: parsedTableData.query,
		},
	};
};

const getTableProvider = provider => {
	switch (provider?.toLowerCase()) {
		case 'orc':
			return 'ORC';
		case 'parquet':
			return 'Parquet';
		case 'avro':
			return 'Avro';
		case 'hive':
			return 'Hive';
		case 'rcfile':
			return 'RCfile';
		case 'jsonfile':
			return 'JSONfile';
		case 'csv':
			return 'CSVfile';
		case 'libsvm':
			return 'LIBSVM';
		default:
			return provider?.toLowerCase();
	}
};

const isValidIndex = indexObject =>
	indexObject['delta.bloomFilter.enabled'] ||
	indexObject['delta.bloomFilter.numItems'] ||
	indexObject['delta.bloomFilter.fpp'] ||
	indexObject['delta.bloomFilter.maxExpectedFpp'];

const convertIndexes = indexes => {
	const indexMap = Object.keys(indexes)
		.filter(columnName => !_.isEmpty(indexes[columnName]) && isValidIndex(indexes[columnName]))
		.reduce((indexMap, columnName) => {
			const indexObject = indexes[columnName];
			const indexString = `fpp = ${indexObject['delta.bloomFilter.fpp']}, numItems = ${indexObject['delta.bloomFilter.numItems']}, maxExpectedFpp = ${indexObject['delta.bloomFilter.maxExpectedFpp']}, enabled = ${indexObject['delta.bloomFilter.enabled']}`;
			if (indexMap[indexString]) {
				return { ...indexMap, [indexString]: [...indexMap[indexString], columnName] };
			}
			return { ...indexMap, [indexString]: [columnName] };
		}, {});
	return Object.keys(indexMap).map(options => ({ options, forColumns: indexMap[options] }));
};

module.exports = {
	getTableData,
	getTableDataFromDDl,
};
