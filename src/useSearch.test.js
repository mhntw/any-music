import test from 'node:test'
import assert from 'node:assert/strict'
import { ref } from 'vue'
import { useSearch } from './useSearch.js'

// 搜索成功后会滚动结果列表，Node 环境给一个空实现即可
globalThis.document = { querySelector: () => null }

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function setup(request, text = '晴天') {
  const keyword = ref(text)
  const error = ref('')
  const activeNav = ref('search')
  const hotWords = ref([])
  const history = []
  const api = useSearch({
    keyword,
    error,
    activeNav,
    hotWords,
    addSearchHistory: value => history.push(value),
    loadHotWords: () => {},
    loadGuessCovers: () => {},
    request,
  })
  return { ...api, keyword, error, activeNav, history }
}

const song = (name, singer, interval = '03:00', source = 'kw') => ({
  id: `${source}:${name}:${singer}`,
  name,
  singer,
  interval,
  source,
})

const manySongs = (count, name, interval = '03:00') =>
  Array.from({ length: count }, (_, index) => song(`${name}${index}`, '周杰伦', interval))

test('搜索：过滤有声内容和无关结果', async () => {
  const { tracks, platformLabel, search } = setup(async (command, { page }) => {
    if (command !== 'search_music' || page !== 0) return []
    return [
      song('晴天', '周杰伦', '04:29'),
      song('晴天 第3集', '喜马拉雅', '08:00'),
      song('晴天 (Live)', '周杰伦', '15:00'),
      song('稻香', '周杰伦', '03:43'),
    ]
  })
  await search()
  assert.deepEqual(
    tracks.value.map(item => item.name),
    ['晴天'],
  )
  assert.equal(platformLabel.value, '酷我')
})

test('长歌名搜不到时回退主歌名', async () => {
  const { tracks, search } = setup(
    async (command, { keyword: q }) => {
      if (command !== 'search_music') return []
      return q === '蜉蝣志' ? [song('蜉蝣志', '石岩', '05:43')] : []
    },
    '蜉蝣志-《凡人修仙传》电视剧问心曲',
  )
  await search()
  assert.deepEqual(
    tracks.value.map(item => item.name),
    ['蜉蝣志'],
  )
})

test('分页：翻页替换为对应页结果并保持来源', async () => {
  const first = manySongs(20, '晴天')
  const second = [song('晴天续1', '周杰伦'), song('晴天续2', '周杰伦')]
  const { tracks, hasMore, searchPage, search, gotoPage } = setup(async (command, { page }) => {
    if (command !== 'search_music') return []
    return page === 0 ? first : second
  })
  await search()
  assert.equal(tracks.value.length, 20)
  assert.equal(hasMore.value, true)

  await gotoPage(1)
  assert.equal(searchPage.value, 1)
  assert.equal(tracks.value.length, 2)
  assert.equal(hasMore.value, false)
})

test('翻页：整页被过滤时保留已有结果', async () => {
  const first = manySongs(20, '晴天')
  const second = manySongs(20, '晴天续', '15:00')
  const { tracks, hasMore, search, gotoPage } = setup(async (command, { page }) => {
    if (command !== 'search_music') return []
    return page === 0 ? first : second
  })
  await search()
  const before = tracks.value.map(item => item.name)
  await gotoPage(1)
  assert.deepEqual(
    tracks.value.map(item => item.name),
    before,
  )
  assert.equal(hasMore.value, false)
})

test('竞态：慢的旧搜索不会覆盖新搜索', async () => {
  const { tracks, keyword, search } = setup(async (command, { keyword: query }) => {
    if (command !== 'search_music') return []
    if (query === '晴天') {
      await sleep(30)
      return [song('晴天', '周杰伦')]
    }
    return [song('稻香', '周杰伦')]
  })
  const oldSearch = search()
  keyword.value = '稻香'
  const newSearch = search()
  await Promise.all([oldSearch, newSearch])
  assert.deepEqual(
    tracks.value.map(item => item.name),
    ['稻香'],
  )
})

test('回到首页会清空关键词与当前搜索结果', async () => {
  const { tracks, keyword, searched, searchPage, hasMore, search, resetToHome } = setup(
    async (command, { page }) => (page === 0 ? manySongs(20, '晴天') : []),
  )
  await search()
  assert.equal(searched.value, true)
  assert.equal(tracks.value.length, 20)

  resetToHome()

  assert.equal(keyword.value, '')
  assert.equal(searched.value, false)
  assert.equal(tracks.value.length, 0)
  assert.equal(searchPage.value, 0)
  assert.equal(hasMore.value, false)
})

test('空关键词不发起搜索，有效关键词会写入历史', async () => {
  const { history, keyword, search } = setup(async () => [], '')
  await search()
  assert.equal(history.length, 0)

  keyword.value = '晴天'
  await search()
  assert.deepEqual(history, ['晴天'])
})

test('相关性：直接搜专辑名时保留该专辑的歌曲', async () => {
  const { tracks, search } = setup(async (command, { page }) => {
    if (command !== 'search_music' || page !== 0) return []
    return [
      { ...song('以父之名', '周杰伦'), albumName: '叶惠美' },
      { ...song('东风破', '周杰伦'), albumName: '叶惠美' },
      { ...song('双截棍', '周杰伦'), albumName: '范特西' },
    ]
  }, '叶惠美')
  await search()
  assert.deepEqual(
    tracks.value.map(item => item.name),
    ['以父之名', '东风破'],
  )
})

test('合并：酷我为主、网易云补充，同歌去重', async () => {
  const { tracks, platformLabel, search } = setup(
    async (command, { page }) => {
      if (page !== 0) return []
      if (command === 'search_music') return [song('晴天', '周杰伦', '04:29', 'kw')]
      if (command === 'search_wy') {
        return [
          song('晴天', '周杰伦', '04:29', 'wy'),
          song('安泊猜想', '周杰伦', '04:10', 'wy'),
        ]
      }
      return []
    },
    '周杰伦',
  )
  await search()
  assert.deepEqual(
    tracks.value.map(item => `${item.source}:${item.name}`),
    ['kw:晴天', 'wy:安泊猜想'],
  )
  assert.equal(platformLabel.value, '酷我 / 网易云')
})
