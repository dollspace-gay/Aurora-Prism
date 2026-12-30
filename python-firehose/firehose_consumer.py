#!/usr/bin/env python3
"""
High-performance AT Protocol Firehose Consumer (Python)

This script connects to the AT Protocol firehose and pushes events to Redis streams.
Based on official atproto examples - uses synchronous approach for simplicity.
"""

import json
import logging
import os
import signal
import sys
import time
from typing import Optional, Any

import redis
from atproto import (
    CAR,
    FirehoseSubscribeReposClient,
    firehose_models,
    models,
    parse_subscribe_repos_message,
)


class SafeJSONEncoder(json.JSONEncoder):
    """JSON encoder that handles bytes, CIDs, and other non-serializable objects."""
    def default(self, obj):
        # Handle bytes objects
        if isinstance(obj, bytes):
            return obj.hex()  # Convert bytes to hex string
        # Handle CID objects (they have a string representation)
        if hasattr(obj, '__str__') and not isinstance(obj, (dict, list, tuple)):
            return str(obj)
        # Fallback to default behavior
        try:
            return super().default(obj)
        except TypeError:
            return repr(obj)

# Configure logging
log_level = os.getenv("LOG_LEVEL", "INFO").upper()
logging.basicConfig(
    level=getattr(logging, log_level),
    format='[%(asctime)s] [%(levelname)s] %(message)s',
    datefmt='%Y-%m-%d %H:%M:%S'
)
logger = logging.getLogger(__name__)


def normalize_firehose_base_uri(relay_url: Optional[str]) -> str:
    """Normalize RELAY_URL into the /xrpc base_uri expected by FirehoseSubscribeReposClient."""
    url = (relay_url or "wss://bsky.network").strip().rstrip("/")
    if url.endswith("/xrpc/com.atproto.sync.subscribeRepos"):
        url = url[: -len("/xrpc/com.atproto.sync.subscribeRepos")]
    elif url.endswith("/com.atproto.sync.subscribeRepos"):
        url = url[: -len("/com.atproto.sync.subscribeRepos")]
    if not url.endswith("/xrpc"):
        url = f"{url}/xrpc"
    return url


class FirehoseConsumer:
    """
    Synchronous AT Protocol firehose consumer that pushes to Redis streams.
    Uses sync Redis client for simplicity (no async/sync bridge issues).
    """
    
    def __init__(
        self,
        relay_url: str = "wss://bsky.network",
        redis_url: str = "redis://localhost:6379",
        stream_key: str = "firehose:events",
        cursor_key: str = "firehose:cursor",
        max_stream_len: int = 500000,
    ):
        self.relay_url = relay_url
        self.redis_url = redis_url
        self.stream_key = stream_key
        self.cursor_key = cursor_key
        self.max_stream_len = max_stream_len
        
        self.redis_client: Optional[redis.Redis] = None
        self.client: Optional[FirehoseSubscribeReposClient] = None
        self.running = False
        self.current_cursor: Optional[int] = None
        self.is_connected = False
        
        # Metrics
        self.event_count = 0
        self.last_event_time = time.time()
        self.start_time = time.time()
        
        # Cursor persistence
        self.last_cursor_save = 0
        self.cursor_save_interval = 5  # seconds
        
        # Recent events buffer for dashboard (keep last 50)
        self.recent_events = []
        
        # Status heartbeat
        self.last_status_update = 0
        self.status_update_interval = 5  # seconds
        
    def connect_redis(self) -> None:
        """Connect to Redis."""
        logger.info(f"Connecting to Redis at {self.redis_url}...")
        
        self.redis_client = redis.from_url(
            self.redis_url,
            decode_responses=True,
            socket_keepalive=True,
        )
        
        # Verify connection
        self.redis_client.ping()
        logger.info("Connected to Redis successfully")
        
        # Load saved cursor
        saved_cursor = self.redis_client.get(self.cursor_key)
        if saved_cursor:
            self.current_cursor = int(saved_cursor)
            logger.info(f"Loaded saved cursor: {self.current_cursor}")
        else:
            logger.info("No saved cursor found, starting from current position")
    
    def save_cursor(self, cursor: int) -> None:
        """Save cursor to Redis for restart recovery."""
        self.current_cursor = cursor
        
        # Save periodically to avoid excessive writes
        now = time.time()
        if now - self.last_cursor_save > self.cursor_save_interval:
            self.last_cursor_save = now
            try:
                self.redis_client.set(self.cursor_key, str(cursor))
            except Exception as e:
                logger.error(f"Error saving cursor: {e}")
    
    def update_status(self) -> None:
        """Update firehose status in Redis for dashboard visibility."""
        now = time.time()
        if now - self.last_status_update > self.status_update_interval:
            self.last_status_update = now
            try:
                status = {
                    "connected": self.is_connected,
                    "url": self.relay_url,
                    "currentCursor": str(self.current_cursor) if self.current_cursor else None,
                }
                # Store with 10 second TTL (will be refreshed by heartbeat)
                self.redis_client.setex(
                    "firehose:status",
                    10,
                    json.dumps(status)
                )
            except Exception as e:
                logger.error(f"Error updating status: {e}")
    
    def broadcast_event(self, event: dict) -> None:
        """Broadcast event to Redis pub/sub for real-time dashboard updates."""
        try:
            # Add to recent events buffer (keep last 50)
            self.recent_events.insert(0, event)
            if len(self.recent_events) > 50:
                self.recent_events.pop()
            
            # Store recent events in Redis (with 10 second TTL)
            self.redis_client.setex(
                "firehose:recent_events",
                10,
                json.dumps(self.recent_events)
            )
            
            # Publish to Redis pub/sub for real-time streaming
            self.redis_client.publish(
                "firehose:events:broadcast",
                json.dumps(event)
            )
        except Exception as e:
            logger.error(f"Error broadcasting event: {e}")
    
    def push_to_redis(self, event_type: str, data: dict, seq: Optional[int] = None) -> None:
        """Push event to Redis stream."""
        try:
            # Use XADD with MAXLEN to prevent infinite stream growth
            # Use SafeJSONEncoder to handle bytes and CIDs
            self.redis_client.xadd(
                self.stream_key,
                {
                    "type": event_type,
                    "data": json.dumps(data, cls=SafeJSONEncoder),
                    "seq": str(seq) if seq else "",
                },
                maxlen=self.max_stream_len,
                approximate=True,
            )
            
            self.event_count += 1
            
            # Log progress every 1000 events
            if self.event_count % 1000 == 0:
                elapsed = time.time() - self.start_time
                rate = self.event_count / elapsed if elapsed > 0 else 0
                logger.info(
                    f"Processed {self.event_count:,} events "
                    f"(~{rate:.0f} events/sec, cursor: {self.current_cursor})"
                )
                
        except Exception as e:
            logger.error(f"Error pushing to Redis: {e}")
            raise
    
    def on_message_handler(self, message: firehose_models.MessageFrame) -> None:
        """Handle incoming firehose message."""
        # Handler is being called - remove debug prints
        logger.debug(f"Handler called")
        
        try:
            logger.debug(f"Received message")
            
            commit = parse_subscribe_repos_message(message)
            logger.debug(f"Parsed: {type(commit).__name__}")
            
            # Handle Commit messages (posts, likes, follows, etc.)
            if isinstance(commit, models.ComAtprotoSyncSubscribeRepos.Commit):
                seq = commit.seq
                self.save_cursor(seq)
                
                # Parse the commit operations and forward rev/time/seq metadata
                data = {
                    "repo": commit.repo,
                    "rev": getattr(commit, "rev", None),
                    "since": getattr(commit, "since", None),
                    "time": getattr(commit, "time", None),
                    "seq": str(seq) if seq is not None else None,
                    "ops": [],
                }
                
                # Parse CAR blocks if available and verify root commit DID & rev
                car = None
                if commit.blocks:
                    try:
                        car = CAR.from_bytes(commit.blocks)
                        if car.root and car.root in car.blocks:
                            root_block = car.blocks.get(car.root)
                            if isinstance(root_block, dict):
                                signed_did = root_block.get("did")
                                signed_rev = root_block.get("rev")
                                if signed_did and signed_did != commit.repo:
                                    logger.warning(
                                        f"Rejected commit seq={seq}: header repo={commit.repo} != signed commit.did={signed_did}"
                                    )
                                    return
                                if signed_rev and data["rev"] and signed_rev != data["rev"]:
                                    logger.warning(
                                        f"Rejected commit seq={seq}: frame rev={data['rev']} != signed commit.rev={signed_rev}"
                                    )
                                    return
                    except Exception as e:
                        logger.debug(f"Could not parse CAR: {e}")
                
                # Process operations
                for op in commit.ops:
                    op_data = {
                        "action": op.action,
                        "path": op.path,
                    }
                    
                    # For create/update actions, we MUST extract the record
                    # The TypeScript event processor requires record.$type to be present
                    if op.action in ["create", "update"]:
                        # Include CID (required for create/update)
                        if hasattr(op, 'cid') and op.cid:
                            op_data["cid"] = str(op.cid)
                        else:
                            # Skip ops without CID for create/update - malformed data
                            logger.debug(f"Skipping {op.action} op without CID: {op.path}")
                            continue
                        
                        # Extract record data from CAR blocks
                        if not car:
                            # No CAR blocks available - skip this op
                            logger.debug(f"Skipping {op.action} op - no CAR blocks: {op.path}")
                            continue
                        
                        try:
                            record_bytes = car.blocks.get(op.cid)
                            if not record_bytes:
                                logger.debug(f"Skipping {op.action} op - CID not in CAR blocks: {op.path}")
                                continue
                            
                            record = models.get_or_create(record_bytes, strict=False)
                            if not record:
                                logger.debug(f"Skipping {op.action} op - could not parse record: {op.path}")
                                continue
                            
                            # Serialize the record and ensure $type field is included
                            if isinstance(record, dict):
                                record_data = dict(record)
                            elif hasattr(record, 'model_dump'):
                                try:
                                    record_data = record.model_dump(by_alias=True, exclude_none=True)
                                except TypeError:
                                    record_data = record.model_dump()
                            elif hasattr(record, 'dict'):
                                try:
                                    record_data = record.dict(by_alias=True, exclude_none=True)
                                except TypeError:
                                    record_data = record.dict()
                            else:
                                record_data = {}
                            
                            # CRITICAL: Add $type field from py_type attribute or path collection
                            # The TypeScript/Python event processors use this to determine record type
                            if hasattr(record, 'py_type') and record.py_type:
                                record_data["$type"] = record.py_type
                            elif "$type" not in record_data:
                                collection_nsid = op.path.split('/')[0] if '/' in op.path else None
                                if collection_nsid:
                                    record_data["$type"] = collection_nsid
                                else:
                                    logger.debug(f"Skipping {op.action} op - no $type available: {op.path}")
                                    continue
                            
                            op_data["record"] = record_data
                            
                        except Exception as e:
                            logger.debug(f"Skipping {op.action} op - extraction error: {op.path} - {e}")
                            continue
                    
                    elif op.action == "delete":
                        # Delete actions only need action and path (no CID or record)
                        pass
                    
                    else:
                        # Unknown action - skip
                        logger.debug(f"Skipping unknown action: {op.action} - {op.path}")
                        continue
                    
                    data["ops"].append(op_data)
                
                logger.debug(f"Pushing commit with {len(data['ops'])} ops")
                self.push_to_redis("commit", data, seq)
                self.last_event_time = time.time()
                
                # Broadcast event to dashboard (only first op for UI)
                if data["ops"]:
                    first_op = data["ops"][0]
                    lexicon = first_op["path"].split('/')[0]
                    self.broadcast_event({
                        "type": "#commit",
                        "lexicon": lexicon,
                        "did": commit.repo,
                        "action": first_op["action"],
                        "timestamp": time.strftime("%H:%M:%S"),
                    })
                
                # Update status heartbeat
                self.update_status()
            
            # Handle Identity messages
            elif isinstance(commit, models.ComAtprotoSyncSubscribeRepos.Identity):
                raw_handle = getattr(commit, 'handle', None)
                clean_handle = (
                    raw_handle
                    if isinstance(raw_handle, str) and raw_handle and not raw_handle.startswith('did:')
                    else None
                )
                data = {"did": commit.did}
                if clean_handle:
                    data["handle"] = clean_handle
                seq = getattr(commit, 'seq', None)
                self.push_to_redis("identity", data, seq)
                if seq:
                    self.save_cursor(seq)
                self.last_event_time = time.time()
                
                # Broadcast event to dashboard
                self.broadcast_event({
                    "type": "#identity",
                    "lexicon": "com.atproto.identity",
                    "did": commit.did,
                    "action": f"→ {clean_handle}" if clean_handle else "update",
                    "timestamp": time.strftime("%H:%M:%S"),
                })
                
                # Update status heartbeat
                self.update_status()
            
            # Handle Account messages
            elif isinstance(commit, models.ComAtprotoSyncSubscribeRepos.Account):
                data = {
                    "did": commit.did,
                    "active": getattr(commit, 'active', True),
                }
                account_status = getattr(commit, 'status', None)
                if account_status:
                    data["status"] = account_status
                seq = getattr(commit, 'seq', None)
                self.push_to_redis("account", data, seq)
                if seq:
                    self.save_cursor(seq)
                self.last_event_time = time.time()
                
                # Broadcast event to dashboard
                self.broadcast_event({
                    "type": "#account",
                    "lexicon": "com.atproto.account",
                    "did": commit.did,
                    "action": "active" if data['active'] else (account_status or "inactive"),
                    "timestamp": time.strftime("%H:%M:%S"),
                })
                
                # Update status heartbeat
                self.update_status()

            # Handle Sync v1.1 #sync messages
            elif hasattr(models.ComAtprotoSyncSubscribeRepos, 'Sync') and isinstance(
                commit, models.ComAtprotoSyncSubscribeRepos.Sync
            ):
                data = {
                    "did": commit.did,
                    "rev": getattr(commit, 'rev', None),
                }
                seq = getattr(commit, 'seq', None)
                self.push_to_redis("sync", data, seq)
                if seq:
                    self.save_cursor(seq)
                self.last_event_time = time.time()
                self.update_status()
            
        except Exception as e:
            logger.error(f"Error handling message: {e}", exc_info=True)
    
    def run(self) -> None:
        """Main run loop."""
        self.running = True
        
        # Connect to Redis
        self.connect_redis()
        
        # Create firehose client
        params = None
        if self.current_cursor:
            params = models.ComAtprotoSyncSubscribeRepos.Params(cursor=self.current_cursor)
            logger.info(f"Resuming from cursor: {self.current_cursor}")
        
        base_uri = normalize_firehose_base_uri(self.relay_url)
        recv_timeout = float(os.getenv("FIREHOSE_RECV_TIMEOUT", "300"))
        logger.info(f"Connecting to firehose ({base_uri}, recv_timeout={recv_timeout}s)...")
        self.client = FirehoseSubscribeReposClient(
            params,
            base_uri=base_uri,
            recv_timeout=recv_timeout if recv_timeout > 0 else None,
        )
        
        logger.info("Firehose client created")
        logger.info("Starting to listen for events...")
        
        # Mark as connected and update status
        self.is_connected = True
        self.update_status()
        
        # Start the client (this blocks until stopped)
        try:
            self.client.start(self.on_message_handler)
        except Exception as e:
            logger.error(f"Error in client.start(): {e}", exc_info=True)
            self.is_connected = False
            self.update_status()
            raise
    
    def stop(self) -> None:
        """Gracefully stop the consumer."""
        logger.info("Stopping firehose consumer...")
        self.running = False
        self.is_connected = False
        
        # Update status to disconnected
        if self.redis_client:
            try:
                self.update_status()
            except:
                pass
        
        # Stop client
        if self.client:
            try:
                self.client.stop()
            except:
                pass
        
        # Save final cursor
        if self.current_cursor and self.redis_client:
            self.redis_client.set(self.cursor_key, str(self.current_cursor))
            logger.info(f"Saved final cursor: {self.current_cursor}")
        
        # Close Redis
        if self.redis_client:
            self.redis_client.close()
        
        # Log final stats
        elapsed = time.time() - self.start_time
        rate = self.event_count / elapsed if elapsed > 0 else 0
        logger.info(
            f"Stopped. Total events: {self.event_count:,} "
            f"(~{rate:.0f} events/sec over {elapsed:.0f}s)"
        )


def main():
    """Main entry point."""
    # Configuration from environment
    relay_url = os.getenv("RELAY_URL", "wss://bsky.network")
    
    # Ensure relay URL includes the full path if not already present
    if relay_url and not relay_url.endswith("/xrpc/com.atproto.sync.subscribeRepos"):
        # Strip trailing slash if present
        relay_url = relay_url.rstrip('/')
    
    redis_url = os.getenv("REDIS_URL", "redis://localhost:6379")
    stream_key = os.getenv("REDIS_STREAM_KEY", "firehose:events")
    cursor_key = os.getenv("REDIS_CURSOR_KEY", "firehose:python_cursor")
    max_stream_len = int(os.getenv("REDIS_MAX_STREAM_LEN", "500000"))
    
    logger.info("=" * 60)
    logger.info("AT Protocol Firehose Consumer (Python)")
    logger.info("=" * 60)
    logger.info(f"Relay URL:         {relay_url}")
    logger.info(f"Redis URL:         {redis_url}")
    logger.info(f"Stream Key:        {stream_key}")
    logger.info(f"Cursor Key:        {cursor_key}")
    logger.info(f"Max Stream Length: {max_stream_len:,}")
    logger.info("=" * 60)
    
    # Create consumer
    consumer = FirehoseConsumer(
        relay_url=relay_url,
        redis_url=redis_url,
        stream_key=stream_key,
        cursor_key=cursor_key,
        max_stream_len=max_stream_len,
    )
    
    # Handle signals for graceful shutdown
    def signal_handler(signum, frame):
        logger.info(f"Received signal {signum}, shutting down...")
        consumer.stop()
        sys.exit(0)
    
    signal.signal(signal.SIGINT, signal_handler)
    signal.signal(signal.SIGTERM, signal_handler)
    
    # Run consumer
    try:
        consumer.run()
    except KeyboardInterrupt:
        logger.info("Keyboard interrupt received")
        consumer.stop()
    except Exception as e:
        logger.error(f"Fatal error: {e}", exc_info=True)
        consumer.stop()
        sys.exit(1)


if __name__ == "__main__":
    main()
