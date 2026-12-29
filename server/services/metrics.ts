import os from 'os';

interface EventCounts {
  '#commit': number;
  '#identity': number;
  '#account': number;
}

interface SystemHealth {
  cpu: number;
  memory: number;
  disk: number;
  network: string;
}

interface EndpointMetrics {
  path: string;
  totalRequests: number;
  successCount: number;
  errorCount: number;
  totalResponseTime: number;
  requests: Array<{ timestamp: number; duration: number; success: boolean }>;
}

export class MetricsService {
  private eventCounts: EventCounts = {
    '#commit': 0,
    '#identity': 0,
    '#account': 0,
  };
  private totalEvents = 0;
  private errorCount = 0;
  private firehoseStatus: 'connected' | 'disconnected' | 'error' =
    'disconnected';
  private lastUpdate = new Date();
  private startTime = new Date();

  private apiRequests: { timestamp: number }[] = [];
  private readonly API_REQUEST_WINDOW = 60000;

  private endpointMetrics: Map<string, EndpointMetrics> = new Map();
  private cleanupInterval: NodeJS.Timeout;

  // CPU tracking for accurate measurements
  private previousCpuTimes: NodeJS.CpuUsage | null = null;
  private previousCpuTimestamp: number = Date.now();

  // Network tracking with rolling window for better accuracy
  private networkBytesReceived = 0;
  private networkBytesSent = 0;
  private previousNetworkTime = Date.now();
  private networkHistory: Array<{
    timestamp: number;
    received: number;
    sent: number;
  }> = [];
  private readonly NETWORK_WINDOW = 10000; // 10 second rolling window

  // 24-hour activity tracking (store events by minute for smooth chart)
  private activityHistory: Array<{
    timestamp: number;
    commit: number;
    identity: number;
    account: number;
  }> = [];
  private readonly ACTIVITY_HISTORY_DURATION = 24 * 60 * 60 * 1000; // 24 hours
  private currentMinuteBucket: {
    timestamp: number;
    commit: number;
    identity: number;
    account: number;
  } | null = null;

  constructor() {
    // Periodic cleanup every 5 minutes to prevent memory leaks
    this.cleanupInterval = setInterval(() => this.cleanup(), 5 * 60 * 1000);
    // Initialize CPU tracking
    this.previousCpuTimes = process.cpuUsage();
    // Initialize first minute bucket
    this.currentMinuteBucket = {
      timestamp: this.getMinuteTimestamp(Date.now()),
      commit: 0,
      identity: 0,
      account: 0,
    };
  }

  private getMinuteTimestamp(time: number): number {
    // Round down to the nearest minute
    return Math.floor(time / 60000) * 60000;
  }

  private cleanup() {
    const now = Date.now();
    const cutoff = now - this.API_REQUEST_WINDOW;

    // Clean up API requests
    this.apiRequests = this.apiRequests.filter((req) => req.timestamp > cutoff);

    // Clean up endpoint metrics
    this.endpointMetrics.forEach((metrics) => {
      metrics.requests = metrics.requests.filter(
        (req) => req.timestamp > cutoff
      );
    });

    // Clean up activity history (keep last 24 hours)
    const activityCutoff = now - this.ACTIVITY_HISTORY_DURATION;
    this.activityHistory = this.activityHistory.filter(
      (entry) => entry.timestamp > activityCutoff
    );
  }

  incrementEvent(type: keyof EventCounts) {
    this.eventCounts[type]++;
    this.totalEvents++;
    this.lastUpdate = new Date();

    // Track in 24-hour history
    const now = Date.now();
    const currentMinute = this.getMinuteTimestamp(now);

    // If we're in a new minute, save the old bucket and create a new one
    if (
      !this.currentMinuteBucket ||
      this.currentMinuteBucket.timestamp !== currentMinute
    ) {
      if (this.currentMinuteBucket) {
        this.activityHistory.push({ ...this.currentMinuteBucket });
      }
      this.currentMinuteBucket = {
        timestamp: currentMinute,
        commit: 0,
        identity: 0,
        account: 0,
      };
    }

    // Increment the appropriate counter
    if (type === '#commit') {
      this.currentMinuteBucket.commit++;
    } else if (type === '#identity') {
      this.currentMinuteBucket.identity++;
    } else if (type === '#account') {
      this.currentMinuteBucket.account++;
    }
  }

  incrementError() {
    this.errorCount++;
  }

  updateFirehoseStatus(status: 'connected' | 'disconnected' | 'error') {
    this.firehoseStatus = status;
  }

  recordApiRequest() {
    const now = Date.now();
    this.apiRequests.push({ timestamp: now });

    const cutoff = now - this.API_REQUEST_WINDOW;
    this.apiRequests = this.apiRequests.filter((req) => req.timestamp > cutoff);
  }

  recordEndpointRequest(path: string, duration: number, success: boolean) {
    if (!this.endpointMetrics.has(path)) {
      this.endpointMetrics.set(path, {
        path,
        totalRequests: 0,
        successCount: 0,
        errorCount: 0,
        totalResponseTime: 0,
        requests: [],
      });
    }

    const metrics = this.endpointMetrics.get(path)!;
    metrics.totalRequests++;
    if (success) {
      metrics.successCount++;
    } else {
      metrics.errorCount++;
    }
    metrics.totalResponseTime += duration;

    const now = Date.now();
    metrics.requests.push({ timestamp: now, duration, success });

    const cutoff = now - this.API_REQUEST_WINDOW;
    metrics.requests = metrics.requests.filter((req) => req.timestamp > cutoff);
  }

  getApiRequestsPerMinute(): number {
    const now = Date.now();
    const cutoff = now - this.API_REQUEST_WINDOW;
    const recentRequests = this.apiRequests.filter(
      (req) => req.timestamp > cutoff
    );
    return recentRequests.length;
  }

  // Function overloads for proper typing
  getEndpointMetrics(path: string): {
    path: string;
    totalRequests: number;
    requestsPerMinute: number;
    avgResponseTime: number;
    successRate: number;
  } | null;
  getEndpointMetrics(): Record<
    string,
    {
      path: string;
      totalRequests: number;
      requestsPerMinute: number;
      avgResponseTime: number;
      successRate: number;
    }
  >;
  getEndpointMetrics(path?: string) {
    if (path) {
      const metrics = this.endpointMetrics.get(path);
      if (!metrics) return null;

      const now = Date.now();
      const cutoff = now - this.API_REQUEST_WINDOW;
      const recentRequests = metrics.requests.filter(
        (req) => req.timestamp > cutoff
      );

      return {
        path: metrics.path,
        totalRequests: metrics.totalRequests,
        requestsPerMinute: recentRequests.length,
        avgResponseTime:
          metrics.totalRequests > 0
            ? Math.round(metrics.totalResponseTime / metrics.totalRequests)
            : 0,
        successRate:
          metrics.totalRequests > 0
            ? (metrics.successCount / metrics.totalRequests) * 100
            : 0,
      };
    }

    const result: Record<
      string,
      {
        path: string;
        totalRequests: number;
        requestsPerMinute: number;
        avgResponseTime: number;
        successRate: number;
      }
    > = {};
    this.endpointMetrics.forEach((metrics, path) => {
      const now = Date.now();
      const cutoff = now - this.API_REQUEST_WINDOW;
      const recentRequests = metrics.requests.filter(
        (req) => req.timestamp > cutoff
      );

      result[path] = {
        path: metrics.path,
        totalRequests: metrics.totalRequests,
        requestsPerMinute: recentRequests.length,
        avgResponseTime:
          metrics.totalRequests > 0
            ? Math.round(metrics.totalResponseTime / metrics.totalRequests)
            : 0,
        successRate:
          metrics.totalRequests > 0
            ? (metrics.successCount / metrics.totalRequests) * 100
            : 0,
      };
    });

    return result;
  }

  getEventCounts() {
    return { ...this.eventCounts };
  }

  getStats() {
    return {
      totalEvents: this.totalEvents,
      errorCount: this.errorCount,
      errorRate:
        this.totalEvents > 0 ? (this.errorCount / this.totalEvents) * 100 : 0,
      firehoseStatus: this.firehoseStatus,
      lastUpdate: this.lastUpdate,
      uptime: Date.now() - this.startTime.getTime(),
      apiRequestsPerMinute: this.getApiRequestsPerMinute(),
    };
  }

  trackNetworkBytes(received: number, sent: number) {
    const now = Date.now();
    this.networkBytesReceived += received;
    this.networkBytesSent += sent;

    // Add to rolling history
    this.networkHistory.push({
      timestamp: now,
      received,
      sent,
    });

    // Clean old entries outside the window
    const cutoff = now - this.NETWORK_WINDOW;
    this.networkHistory = this.networkHistory.filter(
      (entry) => entry.timestamp > cutoff
    );
  }

  async getSystemHealth(): Promise<SystemHealth> {
    // CPU calculation using process.cpuUsage() for accurate measurements
    const currentCpuUsage = process.cpuUsage(
      this.previousCpuTimes || undefined
    );
    const currentTime = Date.now();
    const timeDiff = currentTime - this.previousCpuTimestamp;

    // Calculate CPU percentage: (user + system time in microseconds) / (elapsed time in microseconds)
    // Convert timeDiff from ms to microseconds (*1000)
    const cpuPercent =
      ((currentCpuUsage.user + currentCpuUsage.system) / (timeDiff * 1000)) *
      100;
    const cpu = Math.min(100, Math.max(0, Math.round(cpuPercent)));

    // Update previous values for next calculation
    this.previousCpuTimes = process.cpuUsage();
    this.previousCpuTimestamp = currentTime;

    // Memory calculation (accurate)
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const memory = Math.round(((totalMem - freeMem) / totalMem) * 100);

    // Process memory as disk proxy (since true disk usage requires external deps)
    const processMemUsage = process.memoryUsage();
    const processMemMB = Math.round(processMemUsage.heapUsed / 1024 / 1024);
    const totalMemMB = Math.round(totalMem / 1024 / 1024);
    const disk = Math.min(
      100,
      Math.round((processMemMB / totalMemMB) * 100 * 10)
    ); // Scale up for visibility

    // Network throughput using rolling window for better accuracy
    const cutoff = currentTime - this.NETWORK_WINDOW;
    const recentBytes = this.networkHistory.filter(
      (entry) => entry.timestamp > cutoff
    );

    const totalReceived = recentBytes.reduce(
      (sum, entry) => sum + entry.received,
      0
    );
    const totalSent = recentBytes.reduce((sum, entry) => sum + entry.sent, 0);

    // Calculate rate over the window (10 seconds)
    const windowSeconds = this.NETWORK_WINDOW / 1000;
    const receivedRate = totalReceived / windowSeconds; // bytes/sec
    const sentRate = totalSent / windowSeconds; // bytes/sec

    // Format with adaptive units (B/s, KB/s, MB/s)
    const formatRate = (bytesPerSec: number): string => {
      if (bytesPerSec >= 1024 * 1024) {
        return `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`;
      } else if (bytesPerSec >= 1024) {
        return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
      } else {
        return `${Math.round(bytesPerSec)} B/s`;
      }
    };

    const network = `↓ ${formatRate(receivedRate)} ↑ ${formatRate(sentRate)}`;

    return {
      cpu,
      memory,
      disk,
      network,
    };
  }

  getActivityHistory() {
    // Include current minute bucket if it has data
    const history = [...this.activityHistory];
    if (
      this.currentMinuteBucket &&
      (this.currentMinuteBucket.commit > 0 ||
        this.currentMinuteBucket.identity > 0 ||
        this.currentMinuteBucket.account > 0)
    ) {
      history.push({ ...this.currentMinuteBucket });
    }

    // Fill in any gaps with zero data for smooth chart
    const now = Date.now();
    const oldest = now - this.ACTIVITY_HISTORY_DURATION;
    const filledHistory: typeof history = [];

    // Create a map of existing data
    const dataMap = new Map(history.map((entry) => [entry.timestamp, entry]));

    // Fill in all minutes in the last 24 hours
    for (
      let time = this.getMinuteTimestamp(oldest);
      time <= now;
      time += 60000
    ) {
      const existing = dataMap.get(time);
      if (existing) {
        filledHistory.push(existing);
      } else {
        filledHistory.push({
          timestamp: time,
          commit: 0,
          identity: 0,
          account: 0,
        });
      }
    }

    return filledHistory;
  }

  reset() {
    this.eventCounts = { '#commit': 0, '#identity': 0, '#account': 0 };
    this.totalEvents = 0;
    this.errorCount = 0;
  }

  getFirehoseMetrics() {
    return {
      status: this.firehoseStatus,
      totalEvents: this.totalEvents,
      eventCounts: { ...this.eventCounts },
      errorCount: this.errorCount,
      lastUpdate: this.lastUpdate,
    };
  }
}

export const metricsService = new MetricsService();
