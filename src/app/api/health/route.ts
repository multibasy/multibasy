import { version } from '../../../../package.json'
import { NextResponse } from 'next/server'

/**
 * GET /api/health
 * Health check endpoint for Docker container monitoring
 */
export async function GET() {
    return NextResponse.json({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        version: version,
    })
}
