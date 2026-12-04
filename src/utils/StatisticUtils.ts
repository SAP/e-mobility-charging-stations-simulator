import { isEmpty, isNotEmptyArray } from './Utils.js'

export const average = (dataSet: number[]): number => {
  if (!isNotEmptyArray<number>(dataSet)) {
    return 0
  }
  if (dataSet.length === 1) {
    return dataSet[0]
  }
  return dataSet.reduce((accumulator, number) => accumulator + number, 0) / dataSet.length
}

export const median = (dataSet: number[]): number => {
  if (!isNotEmptyArray<number>(dataSet)) {
    return 0
  }
  if (dataSet.length === 1) {
    return dataSet[0]
  }
  const sortedDataSet = dataSet.slice().sort((a, b) => a - b)
  return (
    (sortedDataSet[(sortedDataSet.length - 1) >> 1] + sortedDataSet[sortedDataSet.length >> 1]) / 2
  )
}

export const min = (...args: number[]): number => Math.min(...args)

export const max = (...args: number[]): number => Math.max(...args)

// TODO: use order statistics tree https://en.wikipedia.org/wiki/Order_statistic_tree  // NOSONAR -- deferred optimization; percentile implementation is correct and tested
export const percentile = (dataSet: number[], percentile: number): number => {
  if (!Array.isArray(dataSet)) {
    throw new TypeError('Data set must be an array')
  }
  if (percentile < 0 || percentile > 100) {
    throw new RangeError('Percentile is not between 0 and 100')
  }
  if (isEmpty(dataSet)) {
    return 0
  }
  const sortedDataSet = dataSet.slice().sort((a, b) => a - b)
  if (percentile === 0 || sortedDataSet.length === 1) {
    return sortedDataSet[0]
  }
  if (percentile === 100) {
    return sortedDataSet[sortedDataSet.length - 1]  // NOSONAR -- documented non-empty/null contract; project deliberately avoids .at(-1) ?? guards
  }
  const base = (percentile / 100) * (sortedDataSet.length - 1)
  const baseIndex = Math.floor(base)
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime out-of-bounds guard: baseIndex+1 can equal sortedDataSet.length; index access is typed as `number` without `noUncheckedIndexedAccess`
  if (sortedDataSet[baseIndex + 1] != null) {
    return (
      sortedDataSet[baseIndex] +
      (base - baseIndex) * (sortedDataSet[baseIndex + 1] - sortedDataSet[baseIndex])
    )
  }
  return sortedDataSet[baseIndex]
}

/**
 * Computes the sample standard deviation of the given data set.
 * @param dataSet - Data set.
 * @param dataSetAverage - Average of the data set.
 * @returns The sample standard deviation of the given data set.
 * @see https://en.wikipedia.org/wiki/Unbiased_estimation_of_standard_deviation
 * @internal
 */
export const std = (dataSet: number[], dataSetAverage: number = average(dataSet)): number => {
  if (!Array.isArray(dataSet)) {
    throw new TypeError('Data set must be an array')
  }
  if (dataSet.length <= 1) {
    return 0
  }
  return Math.sqrt(
    dataSet.reduce((accumulator, num) => accumulator + (num - dataSetAverage) ** 2, 0) /
      (dataSet.length - 1)
  )
}
