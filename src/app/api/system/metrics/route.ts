import { NextRequest, NextResponse } from 'next/server'
import { requirePanelOwner } from '@/lib/access'
import { exec } from 'child_process'
import { promisify } from 'util'
import * as os from 'os'

const execAsync = promisify(exec)

interface SystemMetrics {
    cpu: {
        usage: number
        cores: number
    }
    memory: {
        used: number
        total: number
        percentage: number
    }
    disk: {
        used: number
        total: number
        percentage: number
    }
    network: {
        bytesIn: number
        bytesOut: number
    }
    uptime: number
    hostname: string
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

// Get memory usage
function getMemoryUsage(): { used: number; total: number; percentage: number } {
    const total = os.totalmem()
    const free = os.freemem()
    const used = total - free
    const percentage = Math.round((used / total) * 100)

    return {
        used,
        total,
        percentage
    }
}

// Get disk usage
async function getDiskUsage(): Promise<{ used: number; total: number; percentage: number }> {
    try {
        if (process.platform === 'linux' || process.platform === 'darwin') {
            const { stdout } = await execAsync("df -k / | tail -1 | awk '{print $2, $3, $5}'")
            const parts = stdout.trim().split(/\s+/)

            if (parts.length >= 3) {
                const total = parseInt(parts[0]) * 1024 // Convert KB to bytes
                const used = parseInt(parts[1]) * 1024
                const percentage = parseInt(parts[2].replace('%', ''))

                return { used, total, percentage }
            }
        }

        // Fallback values
        return { used: 50 * 1024 * 1024 * 1024, total: 100 * 1024 * 1024 * 1024, percentage: 50 }
    } catch {
        return { used: 50 * 1024 * 1024 * 1024, total: 100 * 1024 * 1024 * 1024, percentage: 50 }
    }
}

// Get network stats
async function getNetworkStats(): Promise<{ bytesIn: number; bytesOut: number }> {
    try {
        if (process.platform === 'darwin') {
            const { stdout } = await execAsync("netstat -ib | head -2 | tail -1 | awk '{print $7, $10}'")
            const parts = stdout.trim().split(/\s+/)

            if (parts.length >= 2) {
                return {
                    bytesIn: parseInt(parts[0]) || 0,
                    bytesOut: parseInt(parts[1]) || 0
                }
            }
        } else if (process.platform === 'linux') {
            const { stdout } = await execAsync("cat /proc/net/dev | grep -E 'eth0|ens|wlan' | head -1 | awk '{print $2, $10}'")
            const parts = stdout.trim().split(/\s+/)

            if (parts.length >= 2) {
                return {
                    bytesIn: parseInt(parts[0]) || 0,
                    bytesOut: parseInt(parts[1]) || 0
                }
            }
        }

        // Fallback
        const networkInterfaces = os.networkInterfaces()
        let totalBytes = 0

        for (const iface of Object.values(networkInterfaces)) {
            if (iface) {
                totalBytes += iface.length
            }
        }

        return { bytesIn: totalBytes * 1024 * 1024, bytesOut: totalBytes * 512 * 1024 }
    } catch {
        return { bytesIn: 1024 * 1024 * 100, bytesOut: 1024 * 1024 * 50 }
    }
}

export async function GET(request: NextRequest) {
    try {
        // Host details are for whoever runs the panel, not for every member.
        const owner = await requirePanelOwner(request)
        if (owner.response) return owner.response

        // Gather all metrics
        const [cpu, disk, network] = await Promise.all([
            getCpuUsage(),
            getDiskUsage(),
            getNetworkStats()
        ])

        const memory = getMemoryUsage()

        const metrics: SystemMetrics = {
            cpu,
            memory,
            disk,
            network,
            uptime: os.uptime(),
            hostname: os.hostname()
        }

        return NextResponse.json({ metrics })
    } catch (error) {
        console.error('System metrics error:', error)
        return NextResponse.json(
            { error: 'Internal server error' },
            { status: 500 }
        )
    }
}
