// Generated from examples/open-meteo.json — keep in sync.
export default {
  "openapi": "3.0.3",
  "info": {
    "title": "Open-Meteo Weather",
    "version": "1.0.0",
    "description": "Free weather forecast API. No API key required. Used as the demo spec for MCPBridge."
  },
  "servers": [
    {
      "url": "https://api.open-meteo.com"
    }
  ],
  "paths": {
    "/v1/forecast": {
      "get": {
        "operationId": "get_forecast",
        "summary": "Get a weather forecast for a coordinate",
        "description": "Returns current conditions and/or daily aggregates for a latitude/longitude pair. All values are metric by default (celsius, km/h, mm).",
        "parameters": [
          {
            "name": "latitude",
            "in": "query",
            "required": true,
            "description": "WGS84 latitude, -90 to 90.",
            "schema": {
              "type": "number"
            }
          },
          {
            "name": "longitude",
            "in": "query",
            "required": true,
            "description": "WGS84 longitude, -180 to 180.",
            "schema": {
              "type": "number"
            }
          },
          {
            "name": "current",
            "in": "query",
            "description": "Comma-separated current-weather variables, e.g. temperature_2m,relative_humidity_2m,wind_speed_10m,precipitation.",
            "style": "form",
            "explode": false,
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "daily",
            "in": "query",
            "description": "Comma-separated daily variables, e.g. temperature_2m_max,temperature_2m_min,precipitation_sum,sunrise,sunset.",
            "style": "form",
            "explode": false,
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "forecast_days",
            "in": "query",
            "description": "Number of forecast days, 1 to 16. Defaults to 7.",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "maximum": 16
            }
          },
          {
            "name": "timezone",
            "in": "query",
            "description": "IANA timezone name for timestamps, e.g. Asia/Shanghai. Defaults to GMT.",
            "schema": {
              "type": "string"
            }
          }
        ]
      }
    },
    "/v1/elevation": {
      "get": {
        "operationId": "get_elevation",
        "summary": "Get ground elevation above sea level for a coordinate",
        "parameters": [
          {
            "name": "latitude",
            "in": "query",
            "required": true,
            "description": "WGS84 latitude.",
            "schema": {
              "type": "number"
            }
          },
          {
            "name": "longitude",
            "in": "query",
            "required": true,
            "description": "WGS84 longitude.",
            "schema": {
              "type": "number"
            }
          }
        ]
      }
    },
    "/v1/search": {
      "get": {
        "operationId": "search_location",
        "summary": "Look up a place name and get its coordinates",
        "description": "Geocoding lookup. Use this first when the user gives a city name instead of coordinates, then pass the returned latitude/longitude to get_forecast.",
        "servers": [
          {
            "url": "https://geocoding-api.open-meteo.com"
          }
        ],
        "parameters": [
          {
            "name": "name",
            "in": "query",
            "required": true,
            "description": "Place name to search for, minimum 2 characters. e.g. Shanghai.",
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "count",
            "in": "query",
            "description": "Number of matching locations to return, 1 to 100. Defaults to 10.",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "maximum": 100
            }
          },
          {
            "name": "language",
            "in": "query",
            "description": "Result language, e.g. en, zh, de.",
            "schema": {
              "type": "string"
            }
          }
        ]
      }
    }
  }
};
