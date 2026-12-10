const _ = require('lodash');

const splitTableAndViewNames = names => {
	const namesByCategory = _.partition(names, isView);

	return { views: namesByCategory[0].map(name => name.slice(0, -4)), tables: namesByCategory[1] };
};

const getCount = (count, recordSamplingSettings) => {
	const per = recordSamplingSettings.relative.value;

	return recordSamplingSettings.active === 'absolute'
		? recordSamplingSettings.absolute.value
		: Math.round((count / 100) * per);
};

const convertCustomTags = (custom_tags, logger) => {
	try {
		return Object.keys(custom_tags).reduce((tags, tagKey) => {
			return [...tags, { customTagKey: tagKey, customtagvalue: custom_tags[tagKey] }];
		}, []);
	} catch (err) {
		logger.log('error', custom_tags, `Error converting custom tags: ${JSON.stringify(err, null, 2)}`);
		return [];
	}
};

const isView = name => name.slice(-4) === ' (v)';
const isViewDdl = (statement = '') =>
	/^create (or replace |global |temporary |materialized )*view/.test(statement.toLocaleLowerCase());
const isTableDdl = (statement = '') =>
	/^create (or (replace|refresh) )?(external |streaming |temp |temporary )?table/.test(statement.toLocaleLowerCase());

const cleanEntityName = (sparkVersion, name = '') => {
	return isSupportGettingListOfViews(sparkVersion) ? name.replace(/ \(v\)$/, '') : name;
};

const isSupportGettingListOfViews = (sparkVersionString = '') => {
	const MAX_NOT_SUPPORT_VERSION = 6;
	const databricksRuntimeMajorVersion = Number.parseInt(sparkVersionString.slice(0, sparkVersionString.indexOf('.')));
	return databricksRuntimeMajorVersion > MAX_NOT_SUPPORT_VERSION;
};

const getErrorMessage = (error = {}) => {
	if (typeof error === 'string') {
		return error;
	}

	if (error.code === 'ENOTFOUND') {
		return 'Cannot connect to workspace. Please check the Workspace URL or network connection.';
	}

	try {
		const parsedMessage = JSON.parse(error.message);

		if (typeof parsedMessage?.error === 'string') {
			return parsedMessage.error;
		}
	} catch {
		/* the message is not a JSON */
	}

	if (typeof error.description?.error === 'string') {
		return error.description.error;
	}

	return error.message || 'Reverse Engineering error';
};

const removeParentheses = string => string.replaceAll(/^\(|\)$/g, '');

const getTemplateDocByJsonSchema = schema => {
	if (!schema) {
		return;
	}

	if (schema.type === 'numeric') {
		return 1;
	}

	if (schema.type === 'boolean') {
		return true;
	}

	if (schema.type === 'array') {
		return [];
	}

	if (!schema.properties) {
		return '';
	}

	return Object.keys(schema?.properties || {}).reduce((result, name) => {
		return {
			...result,
			[name]: getTemplateDocByJsonSchema(schema?.properties[name]),
		};
	}, {});
};

/**
 *
 * @param {Array<number | string | boolean>} list
 * @returns {number | string | boolean}
 */
const getMostFrequentItemInList = list => {
	const itemToFrequencyMap = {};

	list.forEach(item => {
		if (itemToFrequencyMap[item]) {
			itemToFrequencyMap[item] += 1;
			return;
		}

		itemToFrequencyMap[item] = 1;
	});

	const itemToFrequencyMapEntries = Object.entries(itemToFrequencyMap);
	let mostFrequentItem;
	let maxFrequency = 0;

	for (let [item, frequency] of itemToFrequencyMapEntries) {
		if (frequency > maxFrequency) {
			mostFrequentItem = item;
			maxFrequency = frequency;
		}
	}

	return mostFrequentItem;
};

module.exports = {
	splitTableAndViewNames,
	convertCustomTags,
	getErrorMessage,
	getCount,
	isViewDdl,
	isTableDdl,
	cleanEntityName,
	isSupportGettingListOfViews,
	removeParentheses,
	getTemplateDocByJsonSchema,
	getMostFrequentValueInList: getMostFrequentItemInList,
};
