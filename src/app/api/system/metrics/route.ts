import { NextRequest, NextResponse } from 'next/server'
import { requirePanelOwner } from '@/lib/access'
import { readFile, statfs } from 'fs/promises'
import * as os from 'os'

interface Usage {
    used: number
    total: number
    percentage: number
}

/** Busy share of all cores over a short moment. */
async function getCpuUsage(): Promise<{ usage: number; cores: number }> {
    const sample = () => os.cpus().map((cpu) => ({
        idle: cpu.times.idle,
        total: Object.values(cpu.times).reduce((sum, time) => sum + time, 0),
    }))
    const before = sample()
    await new Promise((resolve) => setTimeout(resolve, 250))
    let idle = 0
    let total = 0
    sample().forEach((cpu, i) => {
        idle += cpu.idle - before[i].idle
        total += cpu.total - before[i].total
    })
    const usage = total > 0 ? Math.round(100 - (idle / total) * 100) : 0
    return { usage: Math.max(0, Math.min(100, usage)), cores: before.length }
}

/** Memory in use, not counting what the kernel gives back on demand (its file cache). */
async function getMemoryUsage(): Promise<Usage> {
    const total = os.totalmem()
    const meminfo = await readFile('/proc/meminfo', 'utf8').catch(() => '')
    const available = Number(meminfo.match(/^MemAvailable:\s+(\d+) kB/m)?.[1]) * 1024
    const used = total - (available || os.freemem())
    return { used, total, percentage: Math.round((used / total) * 100) }
}

/** The disk that holds the panel's data, or null when it cannot be read. */
async function getDiskUsage(): Promise<Usage | null> {
    try {
        const stats = await statfs(process.env.DATA_PATH || '/')
        const total = stats.blocks * stats.bsize
        const used = total - stats.bfree * stats.bsize
        // What an ordinary process can still write is less than what is free.
        return { used, total, percentage: Math.round((used / (used + stats.bavail * stats.bsize)) * 100) }
    } catch {
        return null
    }
}

export async function GET(request: NextRequest) {
    try {
        // Host details are for whoever runs the panel, not for every member.
        const owner = await requirePanelOwner(request)
        if (owner.response) return owner.response

        const [cpu, memory, disk] = await Promise.all([getCpuUsage(), getMemoryUsage(), getDiskUsage()])
        const metrics = { cpu, memory, disk, uptime: os.uptime() }

        return NextResponse.json({ metrics })
    } catch (error) {
        console.error('System metrics error:', error)
        return NextResponse.json(
            { error: 'Internal server error' },
            { status: 500 }
        )
    }
}
