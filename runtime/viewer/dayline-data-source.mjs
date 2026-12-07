import './dayline-data-source.js';

const api = globalThis.DaylineDataSource;
export const resolveDataSourceConfig = api.resolveDataSourceConfig;
export const buildPeriodQueryParams = api.buildPeriodQueryParams;
export const hydratePeriodPayload = api.hydratePeriodPayload;
export const mergePeriodShards = api.mergePeriodShards;
export const createDataSource = api.createDataSource;
export default api;
