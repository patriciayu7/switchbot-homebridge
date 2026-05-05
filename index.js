'use strict';

const crypto = require('crypto');

const PLUGIN_NAME = 'homebridge-switchbot-bot';
const PLATFORM_NAME = 'SwitchBotBot';
const API_BASE = 'https://api.switch-bot.com/v1.1';

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, SwitchBotBotPlatform);
};

class SwitchBotBotPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    this.token = this.config.token;
    this.secret = this.config.secret;
    this.pollInterval = (this.config.pollInterval ?? 60) * 1000;
    this.pressResetMs = this.config.pressResetMs ?? 1000;
    this.deviceOverrides = new Map(
      (this.config.devices || []).map((d) => [d.deviceId, d])
    );

    this.cachedAccessories = [];
    this.handlers = new Map(); // UUID -> BotHandler

    if (!this.token || !this.secret) {
      this.log.error('Missing token or secret in config; plugin disabled.');
      return;
    }

    this.api.on('didFinishLaunching', () => {
      this.discoverDevices().catch((err) => {
        this.log.error('Device discovery failed:', err.message);
      });
    });
  }

  configureAccessory(accessory) {
    this.cachedAccessories.push(accessory);
  }

  async discoverDevices() {
    const res = await this.signedRequest('GET', '/devices');
    const devices = (res.body && res.body.deviceList) || [];
    const bots = devices.filter((d) => d.deviceType === 'Bot');
    this.log.info(`Found ${bots.length} Bot device(s).`);

    const seenUuids = new Set();

    for (const dev of bots) {
      const override = this.deviceOverrides.get(dev.deviceId) || {};
      if (override.hidden) {
        this.log.info(`Skipping hidden Bot ${dev.deviceId}`);
        continue;
      }

      const name = override.name || dev.deviceName || `Bot ${dev.deviceId}`;
      const uuid = this.api.hap.uuid.generate(`switchbot-bot:${dev.deviceId}`);
      seenUuids.add(uuid);

      let accessory = this.cachedAccessories.find((a) => a.UUID === uuid);
      if (!accessory) {
        this.log.info(`Registering new Bot accessory: ${name} (${dev.deviceId})`);
        accessory = new this.api.platformAccessory(name, uuid);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      } else {
        this.log.info(`Restoring cached Bot accessory: ${name} (${dev.deviceId})`);
        accessory.displayName = name;
        this.api.updatePlatformAccessories([accessory]);
      }

      accessory.context.device = dev;
      accessory.context.override = override;

      const handler = new BotHandler(this, accessory);
      this.handlers.set(uuid, handler);
      await handler.init();
    }

    // Remove stale accessories that no longer exist on the account.
    const stale = this.cachedAccessories.filter((a) => !seenUuids.has(a.UUID));
    if (stale.length > 0) {
      this.log.info(`Removing ${stale.length} stale accessory/accessories.`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }
  }

  buildAuthHeaders() {
    const t = Date.now().toString();
    const nonce = crypto.randomUUID();
    const stringToSign = this.token + t + nonce;
    const sign = crypto
      .createHmac('sha256', this.secret)
      .update(stringToSign, 'utf8')
      .digest('base64');
    return {
      Authorization: this.token,
      sign,
      t,
      nonce,
      'Content-Type': 'application/json; charset=utf-8',
    };
  }

  async signedRequest(method, path, body) {
    const url = `${API_BASE}${path}`;
    const init = {
      method,
      headers: this.buildAuthHeaders(),
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }

    const res = await fetch(url, init);
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch (_) {
      throw new Error(`Non-JSON response from SwitchBot API: ${text.slice(0, 200)}`);
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${text}`);
    }
    if (json.statusCode !== undefined && json.statusCode !== 100) {
      throw new Error(`SwitchBot API error ${json.statusCode}: ${json.message || text}`);
    }
    return json;
  }
}

class BotHandler {
  constructor(platform, accessory) {
    this.platform = platform;
    this.log = platform.log;
    this.accessory = accessory;
    this.device = accessory.context.device;
    this.override = accessory.context.override || {};
    this.deviceId = this.device.deviceId;

    this.Service = platform.Service;
    this.Characteristic = platform.Characteristic;

    this.mode = 'press'; // resolved during init()
    this.state = false;
    this.pressResetTimer = null;
  }

  async init() {
    this.setupAccessoryInfo();
    this.service =
      this.accessory.getService(this.Service.Switch) ||
      this.accessory.addService(this.Service.Switch, this.accessory.displayName);
    this.service.setCharacteristic(this.Characteristic.Name, this.accessory.displayName);

    this.service
      .getCharacteristic(this.Characteristic.On)
      .onGet(() => this.state)
      .onSet((value) => this.handleSet(Boolean(value)));

    await this.refreshStatus().catch((err) =>
      this.log.warn(`[${this.deviceId}] initial status refresh failed: ${err.message}`)
    );

    if (this.platform.pollInterval > 0) {
      this.pollTimer = setInterval(() => {
        this.refreshStatus().catch((err) =>
          this.log.debug(`[${this.deviceId}] poll failed: ${err.message}`)
        );
      }, this.platform.pollInterval);
      this.pollTimer.unref?.();
    }
  }

  setupAccessoryInfo() {
    const info =
      this.accessory.getService(this.Service.AccessoryInformation) ||
      this.accessory.addService(this.Service.AccessoryInformation);
    info
      .setCharacteristic(this.Characteristic.Manufacturer, 'SwitchBot')
      .setCharacteristic(this.Characteristic.Model, 'Bot')
      .setCharacteristic(this.Characteristic.SerialNumber, this.deviceId);
  }

  resolveMode(deviceMode) {
    const configured = this.override.mode || 'auto';
    if (configured === 'press' || configured === 'switch') return configured;
    if (deviceMode === 'pressMode') return 'press';
    if (deviceMode === 'switchMode' || deviceMode === 'customMode') return 'switch';
    return 'press';
  }

  async refreshStatus() {
    const res = await this.platform.signedRequest('GET', `/devices/${this.deviceId}/status`);
    const status = res.body || {};
    this.mode = this.resolveMode(status.deviceMode);

    if (this.mode === 'switch' && typeof status.power === 'string') {
      const newState = status.power.toLowerCase() === 'on';
      if (newState !== this.state) {
        this.state = newState;
        this.service?.updateCharacteristic(this.Characteristic.On, this.state);
      }
    }
    this.log.debug(
      `[${this.deviceId}] mode=${this.mode} power=${status.power} battery=${status.battery}`
    );
  }

  async handleSet(value) {
    try {
      if (this.mode === 'press') {
        if (!value) {
          // Pressing OFF in press mode is a no-op; let HomeKit reflect off.
          return;
        }
        await this.sendCommand('press');
        this.state = true;
        this.log.info(`[${this.deviceId}] press`);

        if (this.pressResetTimer) clearTimeout(this.pressResetTimer);
        this.pressResetTimer = setTimeout(() => {
          this.state = false;
          this.service?.updateCharacteristic(this.Characteristic.On, false);
        }, this.platform.pressResetMs);
        this.pressResetTimer.unref?.();
        return;
      }

      // switch mode
      const command = value ? 'turnOn' : 'turnOff';
      await this.sendCommand(command);
      this.state = value;
      this.log.info(`[${this.deviceId}] ${command}`);
    } catch (err) {
      this.log.error(`[${this.deviceId}] command failed: ${err.message}`);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE
      );
    }
  }

  async sendCommand(command, parameter = 'default', commandType = 'command') {
    return this.platform.signedRequest('POST', `/devices/${this.deviceId}/commands`, {
      command,
      parameter,
      commandType,
    });
  }
}
