// 网络异常与响应解析错误不输出请求头、Cookie 或通知凭据。
const request = async (url, options) => {
  let response
  try {
    response = await fetch(url, { ...options, signal: AbortSignal.timeout(30000) })
  } catch {
    throw new Error('网络请求失败或超时')
  }
  return {
    ok: response.ok,
    status: response.status,
    statusText: '',
    json: async () => {
      try {
        return await response.json()
      } catch {
        throw new Error('接口返回的不是有效 JSON')
      }
    },
  }
}
const lines = (value) => String(value || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
// ========== GLaDOS 签到核心逻辑 ==========
const glados = async () => {
  const notice = []
  const pointsSummary = [] // 用于最终汇总各账号积分
  console.log('========== GLaDOS 签到任务开始 ==========')
  // 环境变量检测
  const agents = lines(process.env.GLADOS_UA)
  const cookies = lines(process.env.GLADOS)
  if (!cookies.length) throw new Error('未配置 GLADOS，请更新登录 Cookie')
  if (!agents.length) throw new Error('未配置 GLADOS_UA，请填写同一登录浏览器的 navigator.userAgent')
  if (agents.length !== 1 && agents.length !== cookies.length) {
    throw new Error('GLADOS_UA 必须为一行共用，或与 GLADOS 账号数一致')
  }
  console.log(`📋 共检测到 ${cookies.length} 个账号`)
  console.log(`📋 自定义 UA 数量: ${agents.length}`)
  for (const [index, cookie] of cookies.entries()) {
    const accountNo = index + 1
    console.log(`\n[账号 ${accountNo}] ---------- 开始处理 ----------`)
    try {
      const domain = process.env.DOMAIN || 'glados.cloud'
      const ua = agents.length === 1 ? agents[0] : agents[index]
      
      console.log(`[账号 ${accountNo}] 目标域名: ${domain}`)
      const common = {
        'cookie': cookie,
        'referer': `https://${domain}/console/checkin`,
        'user-agent': ua,
      }
      // 1. 执行签到（与原代码顺序完全一致）
      console.log(`[账号 ${accountNo}] 正在执行签到请求...`)
      const checkinRes = await request(`https://${domain}/api/user/checkin`, {
        method: 'POST',
        headers: { ...common, 'content-type': 'application/json' },
        body: JSON.stringify({ token: domain }),
      })
      // HTTP 层错误捕获（网络错误、404、500等）
      if (!checkinRes.ok) {
        throw new Error(`签到接口HTTP错误: ${checkinRes.status} ${checkinRes.statusText}`)
      }
      const action = await checkinRes.json()
      console.log(`[账号 ${accountNo}] 签到接口响应码: ${action?.code ?? '无'}`)
      // 仅在响应明确说明重复签到时接受 code=1，随后仍验证登录状态。
      const repeatMessages = [
        'checkin repeats! please try tomorrow',
        "today's observation logged. return tomorrow for more points",
      ]
      const responseMessage = String(action?.message || '').trim().replace(/[!.]+$/, '').toLowerCase()
      const alreadyCheckedIn = action?.code === 1 && repeatMessages.includes(responseMessage)
      if (action?.code !== 0 && !alreadyCheckedIn) {
        throw new Error(`签到被拒绝 (code=${Number.isInteger(action?.code) ? action.code : '无'})；请从同一登录浏览器更新 GLADOS 和 GLADOS_UA`)
      }
      if (alreadyCheckedIn) {
        console.log(`[账号 ${accountNo}] 今日已签到过，继续查询剩余天数与积分...`)
      }
      // 2. 获取账号状态（签到后更新剩余天数）
      console.log(`[账号 ${accountNo}] 正在获取账号状态...`)
      const statusRes = await request(`https://${domain}/api/user/status`, {
        method: 'GET',
        headers: { ...common },
      })
      if (!statusRes.ok) {
        throw new Error(`状态接口HTTP错误: ${statusRes.status} ${statusRes.statusText}`)
      }
      const status = await statusRes.json()
      console.log(`[账号 ${accountNo}] 状态接口响应码: ${status?.code ?? '无'}`)
      if (status?.code !== 0) {
        throw new Error('登录状态异常，请更新登录 Cookie 和 UA')
      }
      // 签到成功
      const leftDays = Number(status?.data?.leftDays)

      // ========== 3. 查询当前积分（始终执行，保证运行日志能看到每个账号积分） ==========
      let currentPoints = null
      try {
        console.log(`[账号 ${accountNo}] 正在获取积分...`)
        const pointsRes = await request(`https://${domain}/api/user/points`, {
          method: 'GET',
          headers: { ...common },
        })
        if (!pointsRes.ok) {
          throw new Error(`积分接口HTTP错误: ${pointsRes.status} ${pointsRes.statusText}`)
        }
        const pointsData = await pointsRes.json()
        console.log(`[账号 ${accountNo}] 积分接口响应码: ${pointsData?.code ?? '无'}`)
        if (pointsData?.code !== 0) {
          throw new Error('积分查询被拒绝')
        }
        currentPoints = Number(pointsData?.points) || 0
        console.log(`[账号 ${accountNo}] 💰 当前积分: ${currentPoints} 点`)
        pointsSummary.push(`账号${accountNo}: ${currentPoints} 点`)
      } catch (pointsErr) {
        console.warn(`[账号 ${accountNo}] ⚠️ 积分查询失败: ${pointsErr.message}`)
        pointsSummary.push(`账号${accountNo}: 查询失败`)
      }

      // ========== 4. 积分自动兑换（满500积分自动消耗500积分兑换100天） ==========
      // 开关：AUTO_EXCHANGE，默认关闭；只有显式设为 true 才允许消耗积分。
      // 阈值：EXCHANGE_THRESHOLD，默认 500
      const autoExchange = String(process.env.AUTO_EXCHANGE || 'false').trim().toLowerCase() === 'true'
      const exchangeThreshold = Number(process.env.EXCHANGE_THRESHOLD || 500)
      if (autoExchange && currentPoints != null && currentPoints >= exchangeThreshold) {
        try {
          console.log(`[账号 ${accountNo}] 积分 ${currentPoints} ≥ ${exchangeThreshold}，自动兑换 100 天...`)
          const exRes = await request(`https://${domain}/api/user/exchange`, {
            method: 'POST',
            headers: { ...common, 'content-type': 'application/json' },
            body: JSON.stringify({ planType: 'plan500' }),
          })
          if (!exRes.ok) {
            throw new Error(`兑换接口HTTP错误: ${exRes.status} ${exRes.statusText}`)
          }
          const ex = await exRes.json()
          console.log(`[账号 ${accountNo}] 兑换接口响应码: ${ex?.code ?? '无'}`)
          if (ex?.code !== 0) {
            throw new Error('积分兑换被拒绝')
          }
          const remain = Number(ex?.points) || 0
          console.log(`[账号 ${accountNo}] ✅ 自动兑换成功，消耗500积分，剩余积分: ${remain}`)
          notice.push(
            `【账号${accountNo}】自动兑换成功`,
            '兑换结果: 消耗500积分兑换100天',
            `剩余积分: ${remain}`
          )
        } catch (exErr) {
          // 兑换异常不影响签到结果，单独记录
          console.error(`[账号 ${accountNo}] ⚠️ 自动兑换异常（不影响签到结果）`)
          console.error(`[账号 ${accountNo}] 错误详情: ${exErr.message}`)
          notice.push(
            `【账号${accountNo}】自动兑换失败`,
            `错误: ${exErr.message}`
          )
        }
      } else if (autoExchange) {
        console.log(`[账号 ${accountNo}] 积分 ${currentPoints ?? '未知'} 未达到 ${exchangeThreshold}，本次不兑换`)
      }
      // ========== 新增部分结束 ==========

      console.log(`[账号 ${accountNo}] ✅ ${alreadyCheckedIn ? '今日已签到过' : '签到成功'}`)
      console.log(`[账号 ${accountNo}] 剩余天数: ${leftDays} 天`)
      console.log(`[账号 ${accountNo}] 当前积分: ${currentPoints != null ? currentPoints + ' 点' : '查询失败'}`)
      notice.push(
        `【账号${accountNo}】签到成功`,
        alreadyCheckedIn ? '今日已签到过（无新增积分）' : '签到接口确认成功',
        `剩余天数: ${leftDays} 天`,
        `当前积分: ${currentPoints != null ? currentPoints + ' 点' : '查询失败'}`
      )
    } catch (error) {
      process.exitCode = 1
      console.error(`[账号 ${accountNo}] ❌ 签到失败`)
      console.error(`[账号 ${accountNo}] 错误详情: ${error.message}`)
      
      notice.push(
        `【账号${accountNo}】签到失败`,
        `错误: ${error.message}`,
        `仓库地址: <${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}>`
      )
    }
  }
  // 汇总统计
  const successCount = notice.filter(n => n.includes('签到成功')).length
  const failCount = notice.filter(n => n.includes('签到失败')).length
  console.log('\n========== 各账号当前积分 ==========')
  if (pointsSummary.length) {
    pointsSummary.forEach(line => console.log(`📊 ${line}`))
  } else {
    console.log('📊 无账号积分数据')
  }
  console.log('===================================')
  console.log('\n========== 签到任务处理完成 ==========')
  console.log(`📊 统计结果：成功 ${successCount} 个 | 失败 ${failCount} 个`)
  return notice
}
// ========== 通知推送模块 ==========
const notify = async (notice) => {
  console.log('\n========== 通知推送模块开始 ==========')
  if (!process.env.NOTIFY) {
    console.log('⚠️  未配置 NOTIFY 环境变量，跳过推送通知')
    return
  }
  if (!notice || notice.length === 0) {
    console.log('⚠️  无通知内容，跳过推送')
    return
  }
  const options = String(process.env.NOTIFY).split('\n').filter(Boolean)
  console.log(`📋 共配置 ${options.length} 个通知渠道`)
  for (const [idx, option] of options.entries()) {
    const channelNo = idx + 1
    let channelType = '默认(pushplus)'
    try {
      if (option.startsWith('console:')) {
        channelType = '控制台输出'
        console.log(`\n[通知 ${channelNo}] 正在推送至 ${channelType}`)
        console.log('———————— 通知内容 ————————')
        notice.forEach(line => console.log(line))
        console.log('————————————————————————')
        console.log(`[通知 ${channelNo}] ✅ 控制台输出完成`)
      } else if (option.startsWith('wxpusher:')) {
        channelType = 'WxPusher'
        console.log(`\n[通知 ${channelNo}] 正在推送至 ${channelType}`)
        
        const parts = option.split(':')
        const appToken = parts[1]
        const uids = parts.slice(2)
        
        console.log(`[通知 ${channelNo}] 推送UID数量: ${uids.length}`)
        const res = await request(`https://wxpusher.zjiecode.com/api/send/message`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            appToken: appToken,
            summary: notice[0],
            content: notice.join('<br>'),
            contentType: 3,
            uids: uids,
          }),
        })
        const result = await res.json()
        if (result.code !== 1000) {
          throw new Error('通知接口拒绝请求，请检查通知配置')
        }
        console.log(`[通知 ${channelNo}] ✅ WxPusher 推送成功`)
      } else if (option.startsWith('pushplus:')) {
        channelType = 'PushPlus'
        console.log(`\n[通知 ${channelNo}] 正在推送至 ${channelType}`)
        
        const token = option.split(':')[1]
        const res = await request(`https://www.pushplus.plus/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            token: token,
            title: notice[0],
            content: notice.join('<br>'),
            template: 'markdown',
          }),
        })
        const result = await res.json()
        if (result.code !== 200) {
          throw new Error('通知接口拒绝请求，请检查通知配置')
        }
        console.log(`[通知 ${channelNo}] ✅ PushPlus 推送成功`)
      } else if (option.startsWith('bark:')) {
        channelType = 'Bark'
        console.log(`\n[通知 ${channelNo}] 正在推送至 ${channelType}`)
        
        const barkKey = option.split(':')[1]
        const res = await request(`https://api.day.app/${barkKey}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: notice[0],
            body: notice.slice(1).join('\n'),
          }),
        })
        const result = await res.json()
        if (result.code !== 200) {
          throw new Error('通知接口拒绝请求，请检查通知配置')
        }
        console.log(`[通知 ${channelNo}] ✅ Bark 推送成功`)
      } else if (option.startsWith('qyweixin:')) {
        channelType = '企业微信Webhook'
        console.log(`\n[通知 ${channelNo}] 正在推送至 ${channelType}`)
        
        const qyToken = option.split(':')[1]
        const qyweixinNotifyRebotUrl = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=' + qyToken
        const res = await request(qyweixinNotifyRebotUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            msgtype: 'markdown',
            markdown: {
                content: notice.join('<br>')
            }
          }),
        })
        const result = await res.json()
        if (result.errcode !== 0) {
          throw new Error('通知接口拒绝请求，请检查通知配置')
        }
        console.log(`[通知 ${channelNo}] ✅ 企业微信推送成功`)
      } else {
        // 兼容旧格式：无前缀默认走 pushplus
        channelType = '默认PushPlus(兼容旧格式)'
        console.log(`\n[通知 ${channelNo}] 未识别渠道前缀，使用 ${channelType}`)
        const res = await request(`https://www.pushplus.plus/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            token: option,
            title: notice[0],
            content: notice.join('<br>'),
            template: 'markdown',
          }),
        })
        const result = await res.json()
        if (result.code !== 200) {
          throw new Error('通知接口拒绝请求，请检查通知配置')
        }
        console.log(`[通知 ${channelNo}] ✅ PushPlus 推送成功`)
      }
    } catch (error) {
      process.exitCode = 1
      console.error(`[通知 ${channelNo}] ❌ ${channelType} 推送失败`)
      console.error(`[通知 ${channelNo}] 错误详情: ${error.message}`)
      // 单个渠道失败不中断其他渠道推送
    }
  }
  console.log('\n========== 通知推送模块结束 ==========')
}
// ========== 主入口 ==========
const main = async () => {
  const notice = await glados()
  await notify(notice)
  console.log(process.exitCode ? '\n任务结束，存在失败，请检查上方日志' : '\n全部任务执行完毕')
}
// 全局错误捕获，避免程序静默失败
main().catch(err => {
  console.error('❌ 任务失败:', err.message)
  process.exit(1)
})
